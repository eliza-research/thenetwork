import { type FormEvent, useState } from "react";
import {
  Button,
  Checkbox,
  DataCell,
  DataTable,
  Dialog,
  DialogContent,
  DialogTitle,
  EmptyState,
  Input,
  Kpi,
  KpiGrid,
  Label,
  Progress,
  Segments,
  Select,
  SelectItem,
  StatusMark,
  TableRow,
  Textarea,
} from "@thenetwork/ui";
import type { BdDeal, OutreachMessage, VideoAsset, VipProspect } from "../../src/types.ts";
import { ApiError } from "../api.ts";
import { GmailConnectionPanel, gmailBrowserReady } from "../GmailConnectionPanel.tsx";
import { formatUsdCents, humanize } from "../format.ts";
import { marketingStore, useMarketingStore } from "../store.ts";
import { OutreachOperatorTools } from "./OperatorTools.tsx";
import type { AdCampaignRecord, AdPlatform, VideoLintResult } from "../types.ts";

type SubView = "bd" | "vip" | "video" | "inbox" | "ads";
type DeliveryMode = "gmail_draft" | "gmail_send" | "standard";
type RecipientMode = "contact" | "direct";
type OutreachFilter = "all" | "pending" | "sent" | "replied" | "blocked";

const subViews: { value: SubView; label: string }[] = [
  { value: "bd", label: "Venues & BD" },
  { value: "vip", label: "VIP Salons" },
  { value: "video", label: "Video Factory" },
  { value: "inbox", label: "Outreach & Local Gmail" },
  { value: "ads", label: "Paid Ads" },
];

const adPlatforms: { value: AdPlatform; label: string }[] = [
  { value: "meta", label: "Meta Ads" },
  { value: "google", label: "Google Ads" },
  { value: "tiktok", label: "TikTok Ads" },
  { value: "reddit", label: "Reddit Ads" },
  { value: "x", label: "X Ads" },
];

const adAppOptions = [
  { value: "ntwrk", label: "ntwrk.party" },
  { value: "slop", label: "slop.date" },
  { value: "peon", label: "peon.biz" },
  { value: "friends", label: "friends.help" },
];

const nextBdStage: Record<string, string> = {
  prospect: "enriched",
  enriched: "pitched",
  pitched: "negotiating",
  negotiating: "contracted",
  contracted: "kit_shipped",
  kit_shipped: "live",
  live: "audited",
};

const nextVideoStage: Record<string, string> = {
  trend: "script",
  script: "voice_render",
  voice_render: "qa",
  qa: "published",
  published: "measured",
};

const outreachChannels = [
  { value: "gmail_local", label: "Local Gmail" },
  { value: "email", label: "Email" },
  { value: "x", label: "X" },
  { value: "instagram", label: "Instagram" },
  { value: "tiktok", label: "TikTok" },
  { value: "reddit", label: "Reddit" },
  { value: "linkedin", label: "LinkedIn" },
  { value: "discord", label: "Discord" },
];

const bdVerticals = [
  { value: "ntwrk", label: "ntwrk.party" },
  { value: "slop", label: "slop.date" },
  { value: "peon", label: "peon.biz" },
  { value: "friends", label: "friends.help" },
  { value: "all", label: "All Apps" },
];

const bdContractKinds = [
  { value: "venue_placement", label: "Venue Placement" },
  { value: "event_host_afterparty", label: "Event / Afterparty Host" },
  { value: "nyll_191d_contractor", label: "NYLL 191-d Contractor" },
];

const vipStatuses = ["discovered", "scored", "drafted", "invited", "replied", "onboarded", "declined"];

const gmailStatusLabels: Partial<Record<OutreachMessage["status"], string>> = {
  gmail_pending: "Saved for review",
  gmail_opening: "Opening in Gmail",
  gmail_uncertain: "Check Gmail draft",
  gmail_review: "Open in Gmail",
  gmail_discarded: "Discarded in Gmail",
};

type DraftConfirmation = "reset" | "sent" | "discarded";

const draftConfirmations = {
  reset: { title: "Reset this Gmail draft?", confirm: "I checked Gmail and discarded any draft" },
  sent: { title: "Confirm this email was sent in Gmail?", confirm: "Record as sent" },
  discarded: { title: "Confirm this draft was discarded in Gmail?", confirm: "Record as discarded" },
} satisfies Record<DraftConfirmation, { title: string; confirm: string }>;

function countField(val: number | unknown[] | undefined): number {
  if (typeof val === "number") return val;
  if (Array.isArray(val)) return val.length;
  return 0;
}

function gmailThreadHref(ref: string | null | undefined): string | null {
  if (!ref) return null;
  const cleaned = ref.replace(/^gmail:(?:thread|msg|draft):/i, "").trim();
  if (!cleaned) return null;
  return `https://mail.google.com/mail/u/0/#all/${encodeURIComponent(cleaned)}`;
}

function formatShortTime(iso: string | null | undefined): string {
  if (!iso) return "";
  const dt = new Date(iso);
  return Number.isNaN(dt.getTime()) ? iso : dt.toLocaleString();
}

function GmailDraftActions({ message, gmailEnabled, browserReady, sendReady }: {
  message: OutreachMessage; gmailEnabled: boolean; browserReady: boolean; sendReady: boolean;
}) {
  const [confirmation, setConfirmation] = useState<DraftConfirmation | null>(null);
  const [working, setWorking] = useState(false);

  const act = async (action: "open" | "send" | DraftConfirmation) => {
    setConfirmation(null);
    setWorking(true);
    try {
      if (action === "open") {
        const res = await marketingStore.api.openGmailDraft(message.id);
        marketingStore.recordGmailReceipt({
          at: marketingStore.nowIso(),
          action: "draft",
          ok: res.ok !== false,
          to: message.gmailRecipient ?? message.humanId,
          subject: message.subject ?? undefined,
          mode: "draft",
          status: typeof res.status === "string" ? res.status : "gmail_review",
          externalRef: typeof res.externalRef === "string" ? res.externalRef : message.externalRef,
        });
        marketingStore.pushToast("ok", "Opened draft in local Chrome Gmail.");
      } else if (action === "send") {
        const res = await marketingStore.api.sendGmailOutreach(message.id);
        marketingStore.recordGmailReceipt({
          at: marketingStore.nowIso(),
          action: "send",
          ok: res.ok !== false,
          to: message.gmailRecipient ?? message.humanId,
          subject: message.subject ?? undefined,
          mode: typeof res.mode === "string" ? res.mode : "send",
          status: typeof res.status === "string" ? res.status : "sent",
          externalRef: typeof res.externalRef === "string" ? res.externalRef : message.externalRef,
          threadId: typeof res.threadId === "string" ? res.threadId : null,
          outreachId: message.id,
          reason: typeof res.reason === "string" ? res.reason : null,
        });
        marketingStore.pushToast("ok", "Sent outreach via local Gmail.");
      } else if (action === "reset") {
        await marketingStore.api.resetGmailDraft(message.id);
        marketingStore.pushToast("ok", "Draft reset to ready.");
      } else {
        await marketingStore.api.confirmGmailOutreach(message.id, action);
        marketingStore.pushToast("ok", action === "sent" ? "Email recorded as sent." : "Draft recorded as discarded.");
      }
    } catch (err) {
      marketingStore.pushToast("destructive", err instanceof Error ? err.message : "Local Gmail action failed.");
    } finally {
      await Promise.all([marketingStore.refreshGmailConnection(), marketingStore.loadWorkspaceData("outreach")]);
      setWorking(false);
    }
  };

  if (!gmailEnabled) {
    return <span className="text-xs text-muted-foreground">Configure Local Gmail</span>;
  }

  const statusStr = String(message.status);
  if (statusStr === "gmail_pending" || statusStr === "queued" || statusStr === "drafted") {
    return (
      <div className="flex flex-wrap gap-1.5">
        <Button variant="outline" size="sm" loading={working} disabled={!browserReady} onClick={() => void act("open")}>
          Open Draft
        </Button>
        <Button variant="primary" size="sm" loading={working} disabled={!sendReady} onClick={() => void act("send")}>
          Send Locally
        </Button>
      </div>
    );
  }
  if (statusStr === "failed") {
    return (
      <div className="flex flex-wrap gap-1.5">
        <Button variant="outline" size="sm" loading={working} disabled={!sendReady} onClick={() => void act("send")}>
          Retry Send
        </Button>
      </div>
    );
  }
  if (statusStr !== "gmail_review" && statusStr !== "gmail_uncertain" && statusStr !== "gmail_opening") {
    return null;
  }

  return (
    <div className="flex flex-wrap gap-1.5">
      {message.status === "gmail_review" ? (
        <>
          <Button size="sm" variant="primary" disabled={working} onClick={() => setConfirmation("sent")}>Confirm Sent</Button>
          <Button size="sm" variant="outline" disabled={working} onClick={() => setConfirmation("discarded")}>Discarded</Button>
        </>
      ) : (
        <Button size="sm" variant="outline" disabled={working} onClick={() => setConfirmation("reset")}>Reset Draft</Button>
      )}
      {confirmation ? (
        <Dialog open onOpenChange={(open) => { if (!open) setConfirmation(null); }}>
          <DialogContent>
            <DialogTitle>{draftConfirmations[confirmation].title}</DialogTitle>
            <div className="text-sm">
              <div className="font-medium text-foreground">{message.subject}</div>
              <div className="text-muted-foreground">{message.gmailRecipient}</div>
            </div>
            {confirmation === "reset" ? (
              <p className="text-xs text-muted-foreground">
                Check the open Chrome compose window and Gmail Drafts. Discard any partial copy before resetting.
              </p>
            ) : null}
            <div className="flex flex-wrap justify-end gap-2">
              <Button variant="outline" size="sm" onClick={() => setConfirmation(null)}>Cancel</Button>
              <Button variant="primary" size="sm" onClick={() => void act(confirmation)}>{draftConfirmations[confirmation].confirm}</Button>
            </div>
          </DialogContent>
        </Dialog>
      ) : null}
    </div>
  );
}

export function OutreachPipelinesWorkspace() {
  const s = useMarketingStore();
  const view = s.outreachView;
  const setView = (next: SubView) => marketingStore.setOutreachView(next);
  const [busy, setBusy] = useState<string | null>(null);

  const [dtmfDeal, setDtmfDeal] = useState<BdDeal | null>(null);
  const [dtmfPhone, setDtmfPhone] = useState("");
  const [dtmfChallengePinHint, setDtmfChallengePinHint] = useState<string | null>(null);
  const [dtmfPin, setDtmfPin] = useState("");

  const [bdDialogOpen, setBdDialogOpen] = useState(false);
  const [editingDeal, setEditingDeal] = useState<BdDeal | null>(null);
  const [bdVenue, setBdVenue] = useState("");
  const [bdVertical, setBdVertical] = useState("ntwrk");
  const [bdEmail, setBdEmail] = useState("");
  const [bdPhone, setBdPhone] = useState("");
  const [bdOfferUsd, setBdOfferUsd] = useState("250");
  const [bdNotes, setBdNotes] = useState("");
  const [bdContractKind, setBdContractKind] = useState("venue_placement");
  const [contractModal, setContractModal] = useState<{ venue: string; hash: string; text: string } | null>(null);

  const [qrCode, setQrCode] = useState("");
  const [qrDest, setQrDest] = useState("https://ntwrk.party/?ref=venue");
  const [qrQty, setQrQty] = useState("250");
  const [qrDealId, setQrDealId] = useState("none");

  const [vipDialogOpen, setVipDialogOpen] = useState(false);
  const [editingVip, setEditingVip] = useState<VipProspect | null>(null);
  const [vipName, setVipName] = useState("");
  const [vipArchetype, setVipArchetype] = useState("founder_builder");
  const [vipOrg, setVipOrg] = useState("");
  const [vipSource, setVipSource] = useState("manual_research");
  const [vipEmailInput, setVipEmailInput] = useState("");
  const [vipStatusInput, setVipStatusInput] = useState("discovered");
  const [vipHooks, setVipHooks] = useState<Record<string, string>>({});
  const [vipEmails, setVipEmails] = useState<Record<string, string>>({});
  const [vipDraftEdits, setVipDraftEdits] = useState<Record<string, string>>({});
  const [vipFollowUps, setVipFollowUps] = useState<Record<string, string>>({});

  const [videoDialogOpen, setVideoDialogOpen] = useState(false);
  const [editingVideo, setEditingVideo] = useState<VideoAsset | null>(null);
  const [vidTitle, setVidTitle] = useState("");
  const [vidHook, setVidHook] = useState("");
  const [vidScript, setVidScript] = useState("");
  const [vidPlatform, setVidPlatform] = useState("tiktok");
  const [vidFtc, setVidFtc] = useState(true);
  const [vidSponsored, setVidSponsored] = useState(true);
  const [videoLints, setVideoLints] = useState<Record<string, VideoLintResult>>({});
  const [metricsVideo, setMetricsVideo] = useState<VideoAsset | null>(null);
  const [metricsViews, setMetricsViews] = useState("0");
  const [metricsRet3s, setMetricsRet3s] = useState("0");
  const [metricsSignups, setMetricsSignups] = useState("0");

  const [outreachHumanId, setOutreachHumanId] = useState("");
  const [recipientMode, setRecipientMode] = useState<RecipientMode>("contact");
  const [directEmail, setDirectEmail] = useState("");
  const [outreachAgentId, setOutreachAgentId] = useState("");
  const [outreachChannel, setOutreachChannel] = useState("gmail_local");
  const [deliveryMode, setDeliveryMode] = useState<DeliveryMode>("gmail_draft");
  const [outreachSubject, setOutreachSubject] = useState("");
  const [outreachBody, setOutreachBody] = useState("");
  const [outreachFilter, setOutreachFilter] = useState<OutreachFilter>("all");
  const [confirmedRecipient, setConfirmedRecipient] = useState<string | null>(null);
  const [threadHumanId, setThreadHumanId] = useState<string | null>(null);
  const [simReplyText, setSimReplyText] = useState("");
  const [simReplyTarget, setSimReplyTarget] = useState<string | null>(null);

  const [adDialogOpen, setAdDialogOpen] = useState(false);
  const [adPlatform, setAdPlatform] = useState<AdPlatform>("meta");
  const [adAppId, setAdAppId] = useState("ntwrk");
  const [adCity, setAdCity] = useState(s.selectedCity || "nyc");
  const [adName, setAdName] = useState("");
  const [adDailyUsd, setAdDailyUsd] = useState("100");
  const [adDestUrl, setAdDestUrl] = useState("https://ntwrk.party");
  const [adAccountId, setAdAccountId] = useState("");
  const [adCopy, setAdCopy] = useState("");
  const [convDialogOpen, setConvDialogOpen] = useState(false);
  const [convPlatform, setConvPlatform] = useState<AdPlatform>("meta");
  const [convEventName, setConvEventName] = useState("CompleteRegistration");
  const [convValueUsd, setConvValueUsd] = useState("15");

  const [appliedPrefill, setAppliedPrefill] = useState(s.outreachPrefill);
  if (s.outreachPrefill && s.outreachPrefill !== appliedPrefill) {
    setAppliedPrefill(s.outreachPrefill);
    setRecipientMode("direct");
    setDirectEmail(s.outreachPrefill.to);
    setOutreachChannel("gmail_local");
    setDeliveryMode(s.outreachPrefill.mode ?? "gmail_draft");
    setOutreachSubject(s.outreachPrefill.subject);
    if (s.outreachPrefill.body !== undefined) {
      setOutreachBody(s.outreachPrefill.body);
    }
    setConfirmedRecipient(null);
  }

  const { campaigns, agents, deals, qrBatches, vips, videos, outreach, humans, adCampaigns } = s.datasets;
  const adAdapters = s.datasets.adAdapters.length > 0 ? s.datasets.adAdapters : (s.summary?.overview.adAdapters ?? []);
  const activeCampaignId = s.selectedCampaignId || campaigns[0]?.id || "";
  const selectedAgentId = outreachAgentId || agents[0]?.id || "";
  const isEmailChannel = outreachChannel === "gmail_local" || outreachChannel === "email";
  const isGmailReview = isEmailChannel && deliveryMode === "gmail_draft";
  const isGmailDirectSend = isEmailChannel && deliveryMode === "gmail_send";
  const isDirectEmailMode = isEmailChannel && recipientMode === "direct";
  const humanId = outreachHumanId || (isGmailReview ? "" : (humans[0]?.id ?? ""));
  const recipient = humans.find((h) => h.id === humanId);
  const effectiveDirectTo = directEmail.trim();
  const expectedEmail = Boolean(confirmedRecipient && confirmedRecipient === recipient?.contactEmail);
  const gmailEnabled = s.gmailStatus?.configured ?? s.gmailDraftsEnabled;
  const browserReady = gmailBrowserReady(s);
  const sendReady = browserReady && s.gmailStatus?.sendEnabled === true;

  const openCreateBd = () => {
    setEditingDeal(null);
    setBdVenue("");
    setBdVertical("ntwrk");
    setBdEmail("");
    setBdPhone("");
    setBdOfferUsd("250");
    setBdNotes("");
    setBdDialogOpen(true);
  };

  const openEditBd = (deal: BdDeal) => {
    setEditingDeal(deal);
    setBdVenue(deal.venueName);
    setBdVertical(deal.vertical);
    setBdEmail(deal.contactEmail ?? "");
    setBdPhone(deal.businessPhone ?? "");
    setBdOfferUsd(String(Math.round(deal.offeredCents / 100)));
    setBdNotes(deal.notes ?? "");
    setBdDialogOpen(true);
  };

  const handleSaveBd = async (event: FormEvent) => {
    event.preventDefault();
    if (!bdVenue.trim() || !activeCampaignId) {
      marketingStore.pushToast("destructive", "Venue name and active campaign are required.");
      return;
    }
    setBusy("save-bd");
    try {
      const offeredCents = Math.max(0, Math.round((Number.parseFloat(bdOfferUsd) || 0) * 100));
      if (editingDeal) {
        await marketingStore.api.updateBdDeal(editingDeal.id, {
          venueName: bdVenue.trim(),
          contactEmail: bdEmail.trim() || null,
          businessPhone: bdPhone.trim() || null,
          offeredCents,
          notes: bdNotes.trim() || null,
        });
        marketingStore.pushToast("ok", `Updated ${bdVenue.trim()}`);
      } else {
        await marketingStore.api.createBdDeal({
          campaignId: activeCampaignId,
          city: s.selectedCity,
          venueName: bdVenue.trim(),
          vertical: bdVertical,
          contactEmail: bdEmail.trim() || null,
          businessPhone: bdPhone.trim() || null,
          offeredCents,
          notes: bdNotes.trim() || null,
        });
        marketingStore.pushToast("ok", `Created BD deal for ${bdVenue.trim()}`);
      }
      setBdDialogOpen(false);
      await marketingStore.loadWorkspaceData("outreach");
    } catch (err) {
      marketingStore.pushToast("destructive", err instanceof Error ? err.message : "Failed to save BD deal");
    } finally {
      setBusy(null);
    }
  };

  const openDtmfModal = (deal: BdDeal) => {
    setDtmfDeal(deal);
    setDtmfPhone(deal.businessPhone ?? "+12125550199");
    setDtmfChallengePinHint(null);
    setDtmfPin("");
  };

  const handleIssueDtmf = async (event: FormEvent) => {
    event.preventDefault();
    if (!dtmfDeal || !dtmfPhone.trim()) return;
    setBusy("dtmf-issue");
    try {
      const res = await marketingStore.api.startBdCallback(dtmfDeal.id, dtmfPhone.trim());
      setDtmfChallengePinHint(res.expectedPin ?? null);
      marketingStore.pushToast("info", "DTMF callback challenge issued");
    } catch (err) {
      marketingStore.pushToast("destructive", err instanceof Error ? err.message : "Challenge failed");
    } finally {
      setBusy(null);
    }
  };

  const handleVerifyDtmf = async (event: FormEvent) => {
    event.preventDefault();
    const cleanedPin = dtmfPin.trim();
    if (!dtmfDeal || !cleanedPin) return;
    if (!/^\d{6}$/.test(cleanedPin)) {
      marketingStore.pushToast("destructive", "Enter the 6-digit spoken DTMF PIN.");
      return;
    }
    setBusy("dtmf-verify");
    try {
      await marketingStore.api.verifyBdCallbackPin(dtmfDeal.id, cleanedPin);
      marketingStore.pushToast("ok", `Verified callback for ${dtmfDeal.venueName}`);
      setDtmfDeal(null);
      await marketingStore.loadWorkspaceData("outreach");
    } catch (err) {
      marketingStore.pushToast("destructive", err instanceof Error ? err.message : "PIN verification failed");
    } finally {
      setBusy(null);
    }
  };

  const handleCreateAdCampaign = async (event: FormEvent) => {
    event.preventDefault();
    const cleanName = adName.trim();
    const cleanUrl = adDestUrl.trim();
    const dailyBudgetCents = Math.max(100, Math.round((Number.parseFloat(adDailyUsd) || 0) * 100));
    if (!cleanName || !cleanUrl) {
      marketingStore.pushToast("destructive", "Enter an ad campaign name and destination URL.");
      return;
    }
    setBusy("create-ad");
    try {
      await marketingStore.api.createAdCampaign({
        ...(activeCampaignId ? { campaignId: activeCampaignId } : {}),
        platform: adPlatform,
        appId: adAppId,
        city: adCity.trim() || s.selectedCity || "nyc",
        name: cleanName,
        dailyBudgetCents,
        destinationUrl: cleanUrl,
        ...(adAccountId.trim() ? { accountId: adAccountId.trim() } : {}),
        ...(adCopy.trim() ? { adCopy: adCopy.trim() } : {}),
      });
      setAdDialogOpen(false);
      setAdName("");
      setAdAccountId("");
      setAdCopy("");
      marketingStore.pushToast("ok", `Created ${adPlatform.toUpperCase()} ad campaign "${cleanName}"`);
      await marketingStore.loadWorkspaceData("outreach");
    } catch (err) {
      marketingStore.pushToast("destructive", err instanceof Error ? err.message : "Failed to create ad campaign");
    } finally {
      setBusy(null);
    }
  };

  const handleSendTestConversion = async (event: FormEvent) => {
    event.preventDefault();
    const eventName = convEventName.trim() || "CompleteRegistration";
    const valueCents = Math.max(0, Math.round((Number.parseFloat(convValueUsd) || 0) * 100));
    setBusy("send-ad-conv");
    try {
      const eventId = `conv-${convPlatform}-${typeof crypto !== "undefined" && typeof crypto.randomUUID === "function" ? crypto.randomUUID().slice(0, 8) : String(adCampaigns.length + 1)}`;
      await marketingStore.api.sendAdConversion({
        platform: convPlatform,
        eventName,
        eventId,
        valueCents,
        ...(activeCampaignId ? { campaignId: activeCampaignId } : {}),
      });
      setConvDialogOpen(false);
      marketingStore.pushToast("ok", `Forwarded ${eventName} conversion to ${convPlatform.toUpperCase()}`);
    } catch (err) {
      marketingStore.pushToast("destructive", err instanceof Error ? err.message : "Conversion dispatch failed");
    } finally {
      setBusy(null);
    }
  };

  const handleToggleAdCampaign = async (campaign: AdCampaignRecord) => {
    const isPaused = campaign.status === "paused";
    setBusy(`ad-${campaign.id}`);
    try {
      if (isPaused) {
        await marketingStore.api.resumeAdCampaign(campaign.id);
        marketingStore.pushToast("ok", `Resumed ad campaign "${campaign.name}"`);
      } else {
        await marketingStore.api.pauseAdCampaign(campaign.id);
        marketingStore.pushToast("ok", `Paused ad campaign "${campaign.name}"`);
      }
      await marketingStore.loadWorkspaceData("outreach");
    } catch (err) {
      marketingStore.pushToast("destructive", err instanceof Error ? err.message : "Failed to update ad campaign");
    } finally {
      setBusy(null);
    }
  };

  const handleCreateQr = async (event: FormEvent) => {
    event.preventDefault();
    if (!activeCampaignId || !qrCode.trim()) {
      marketingStore.pushToast("destructive", "Enter a QR batch code.");
      return;
    }
    setBusy("create-qr");
    try {
      await marketingStore.api.createQrBatch({
        campaignId: activeCampaignId,
        city: s.selectedCity,
        batchCode: qrCode.trim(),
        destinationUrl: qrDest.trim() || "https://ntwrk.party",
        printQty: Math.max(10, Number.parseInt(qrQty, 10) || 250),
        ...(qrDealId !== "none" ? { assignedToType: "bd_deal", assignedToId: qrDealId } : {}),
      });
      setQrCode("");
      setQrDealId("none");
      marketingStore.pushToast("ok", "QR batch created");
      await marketingStore.loadWorkspaceData("outreach");
    } catch (err) {
      marketingStore.pushToast("destructive", err instanceof Error ? err.message : "QR batch failed");
    } finally {
      setBusy(null);
    }
  };

  const handleBindQr = async (batchId: string, dealId: string) => {
    if (!dealId || dealId === "none") return;
    setBusy(`bind-qr-${batchId}`);
    try {
      await marketingStore.api.updateQrBatch(batchId, { assignedToType: "bd_deal", assignedToId: dealId });
      await marketingStore.api.updateBdDeal(dealId, { qrBatchId: batchId });
      marketingStore.pushToast("ok", "Bound QR batch to venue deal");
      await marketingStore.loadWorkspaceData("outreach");
    } catch (err) {
      marketingStore.pushToast("destructive", err instanceof Error ? err.message : "QR binding failed");
    } finally {
      setBusy(null);
    }
  };

  const openCreateVip = () => {
    setEditingVip(null);
    setVipName("");
    setVipArchetype("founder_builder");
    setVipOrg("");
    setVipSource("manual_research");
    setVipEmailInput("");
    setVipStatusInput("discovered");
    setVipDialogOpen(true);
  };

  const openEditVip = (vip: VipProspect) => {
    setEditingVip(vip);
    setVipName(vip.name);
    setVipArchetype(vip.archetype);
    setVipOrg(vip.organization ?? "");
    setVipSource(vip.publicSource);
    setVipEmailInput(vip.contactEmail ?? "");
    setVipStatusInput(vip.status);
    setVipDialogOpen(true);
  };

  const handleSaveVip = async (event: FormEvent) => {
    event.preventDefault();
    if (!vipName.trim() || !activeCampaignId) {
      marketingStore.pushToast("destructive", "VIP name and active campaign are required.");
      return;
    }
    setBusy("save-vip");
    try {
      if (editingVip) {
        await marketingStore.api.updateVip(editingVip.id, {
          name: vipName.trim(),
          organization: vipOrg.trim() || null,
          contactEmail: vipEmailInput.trim() || null,
          status: vipStatusInput,
        });
        marketingStore.pushToast("ok", `Updated VIP ${vipName.trim()}`);
      } else {
        await marketingStore.api.createVip({
          campaignId: activeCampaignId,
          city: s.selectedCity,
          name: vipName.trim(),
          archetype: vipArchetype.trim() || "founder_builder",
          organization: vipOrg.trim() || null,
          publicSource: vipSource.trim() || "manual_research",
          contactEmail: vipEmailInput.trim() || null,
        });
        marketingStore.pushToast("ok", `Created VIP prospect ${vipName.trim()}`);
      }
      setVipDialogOpen(false);
      await marketingStore.loadWorkspaceData("outreach");
    } catch (err) {
      marketingStore.pushToast("destructive", err instanceof Error ? err.message : "Failed to save VIP");
    } finally {
      setBusy(null);
    }
  };

  const openCreateVideo = () => {
    setEditingVideo(null);
    setVidTitle("");
    setVidHook("");
    setVidScript("");
    setVidPlatform("tiktok");
    setVidFtc(true);
    setVidSponsored(true);
    setVideoDialogOpen(true);
  };

  const openEditVideo = (asset: VideoAsset) => {
    setEditingVideo(asset);
    setVidTitle(asset.title);
    setVidHook(asset.hook);
    setVidScript(asset.script);
    setVidPlatform(asset.platform ?? "tiktok");
    setVidFtc(asset.ftcDisclosed);
    setVidSponsored(asset.sponsored !== false);
    setVideoDialogOpen(true);
  };

  const handleSaveVideo = async (event: FormEvent) => {
    event.preventDefault();
    if (!vidTitle.trim() || !vidHook.trim() || !vidScript.trim() || !activeCampaignId) {
      marketingStore.pushToast("destructive", "Title, hook, and script are required.");
      return;
    }
    setBusy("save-video");
    try {
      if (editingVideo) {
        await marketingStore.api.updateVideo(editingVideo.id, {
          title: vidTitle.trim(),
          hook: vidHook.trim(),
          script: vidScript.trim(),
          platform: vidPlatform,
          ftcDisclosed: vidFtc,
          sponsored: vidSponsored,
        });
        marketingStore.pushToast("ok", `Updated "${vidTitle.trim()}"`);
      } else {
        await marketingStore.api.createVideo({
          campaignId: activeCampaignId,
          agentId: selectedAgentId || null,
          title: vidTitle.trim(),
          hook: vidHook.trim(),
          script: vidScript.trim(),
          platform: vidPlatform,
          ftcDisclosed: vidFtc,
          sponsored: vidSponsored,
        });
        marketingStore.pushToast("ok", `Created video asset "${vidTitle.trim()}"`);
      }
      setVideoDialogOpen(false);
      await marketingStore.loadWorkspaceData("outreach");
    } catch (err) {
      marketingStore.pushToast("destructive", err instanceof Error ? err.message : "Failed to save video asset");
    } finally {
      setBusy(null);
    }
  };

  const handleSaveVideoMetrics = async (event: FormEvent) => {
    event.preventDefault();
    if (!metricsVideo) return;
    setBusy("save-metrics");
    try {
      await marketingStore.api.recordVideoMetrics(metricsVideo.id, {
        views: Math.max(0, Number.parseInt(metricsViews, 10) || 0),
        retention3sPct: Math.max(0, Math.min(100, Number.parseFloat(metricsRet3s) || 0)),
        signups: Math.max(0, Number.parseInt(metricsSignups, 10) || 0),
      });
      marketingStore.pushToast("ok", `Recorded 72h metrics for "${metricsVideo.title}"`);
      setMetricsVideo(null);
      await marketingStore.loadWorkspaceData("outreach");
    } catch (err) {
      marketingStore.pushToast("destructive", err instanceof Error ? err.message : "Failed to save video metrics");
    } finally {
      setBusy(null);
    }
  };

  const handleLintVideo = async (asset: VideoAsset) => {
    setBusy(`lint-${asset.id}`);
    try {
      const matchedAgent = agents.find((a) => a.id === asset.agentId);
      const idLower = asset.id.toLowerCase();
      const inferredPersona =
        matchedAgent?.personaId ??
        (["chadwick", "sloane", "peon", "venn", "operator"].find((p) => idLower.includes(p)) ?? "sloane");
      const personaAppMap: Record<string, string> = {
        chadwick: "slop",
        sloane: "slop",
        peon: "peon",
        venn: "friends",
        operator: "ntwrk",
      };
      const inferredAppId = matchedAgent?.appId ?? personaAppMap[inferredPersona] ?? "slop";
      const res = await marketingStore.api.lintVideo({
        id: asset.id,
        personaId: inferredPersona,
        appId: inferredAppId,
        title: asset.title,
        hookText: asset.hook,
        dialogue: asset.script,
        sponsored: asset.sponsored ?? true,
        ftcDisclosureText: asset.ftcDisclosed ? "#Ad" : null,
      });
      setVideoLints((prev) => ({ ...prev, [asset.id]: res.lint }));
      marketingStore.pushToast(res.lint.pass ? "ok" : "destructive", res.lint.pass ? "Script lint passed" : `Script lint found ${res.lint.errors.length} error(s)`);
    } catch (err) {
      marketingStore.pushToast("destructive", err instanceof Error ? err.message : "Lint failed");
    } finally {
      setBusy(null);
    }
  };

  const handlePollGmail = async () => {
    setBusy("poll-gmail");
    try {
      const res = await marketingStore.api.pollGmailInbox({ campaignId: activeCampaignId || undefined, sinceDays: 7 });
      marketingStore.recordGmailPoll(res);
      const scanned = res.scanned ?? res.polled ?? 0;
      const ignored = Array.isArray(res.messages)
        ? res.messages.filter((m) => m.isTracked === false || m.tracked === false || m.kind === "ignored").length
        : 0;
      const replies = res.repliesCount ?? countField(res.replies);
      const bounces = res.bouncesCount ?? countField(res.bounces);
      const stops = res.stopsCount ?? countField(res.stops);
      const minors = res.minorsCount ?? countField(res.minorSignals ?? res.minors);
      marketingStore.pushToast(
        res.ok === false ? "destructive" : "ok",
        res.ok === false
          ? (res.reason ?? "Gmail poll failed")
          : `Polled Gmail: ${scanned} scanned · ${replies} replies · ${bounces} bounces · ${stops} STOPs · ${minors} minors${ignored > 0 ? ` · ${ignored} untracked ignored` : ""}`,
      );
      await Promise.all([marketingStore.refreshGmailConnection(), marketingStore.loadWorkspaceData("outreach")]);
    } catch (err) {
      marketingStore.pushToast("destructive", err instanceof Error ? err.message : "Gmail inbox poll failed");
    } finally {
      setBusy(null);
    }
  };

  const handleQueueOutreach = async (event: FormEvent) => {
    event.preventDefault();
    if (isGmailDirectSend && !sendReady) return;
    if (isDirectEmailMode) {
      const cleanSubject = outreachSubject.trim();
      if (!effectiveDirectTo || !outreachBody.trim()) {
        marketingStore.pushToast("destructive", "Enter a recipient email and message body.");
        return;
      }
      if (!cleanSubject) {
        marketingStore.pushToast("destructive", "Enter an email subject.");
        return;
      }
      const mode: "draft" | "send" = isGmailDirectSend ? "send" : "draft";
      if (mode === "draft" && !browserReady) {
        marketingStore.pushToast("destructive", "Verify Local Chrome connection before opening a draft.");
        return;
      }
      setBusy("queue-outreach");
      try {
        const res =
          mode === "send"
            ? await marketingStore.api.sendGmailLocal({
                to: effectiveDirectTo,
                subject: cleanSubject,
                bodyText: outreachBody.trim(),
                campaignId: activeCampaignId || undefined,
                agentId: selectedAgentId || undefined,
                expectedEmail: true,
              })
            : await marketingStore.api.createGmailDraft({
                to: effectiveDirectTo,
                subject: cleanSubject,
                bodyText: outreachBody.trim(),
                campaignId: activeCampaignId || undefined,
                agentId: selectedAgentId || undefined,
                expectedEmail: true,
              });
        marketingStore.recordGmailReceipt({
          at: marketingStore.nowIso(),
          action: mode,
          ok: res.ok !== false,
          to: effectiveDirectTo,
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
          mode === "send"
            ? `Dispatched local Gmail to ${effectiveDirectTo}`
            : `Opened local Gmail draft to ${effectiveDirectTo}`,
        );
        setOutreachSubject("");
        setOutreachBody("");
        await Promise.all([marketingStore.refreshGmailConnection(), marketingStore.loadWorkspaceData("outreach")]);
      } catch (err) {
        const msg = err instanceof Error ? err.message : "Local Gmail action blocked";
        marketingStore.recordGmailReceipt({
          at: marketingStore.nowIso(),
          action: mode,
          ok: false,
          to: effectiveDirectTo,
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
      return;
    }

    if (!activeCampaignId || !selectedAgentId || !humanId || !outreachBody.trim()) {
      marketingStore.pushToast("destructive", "Select a contact and enter message body.");
      return;
    }
    const cleanSubject = outreachSubject.trim();
    if ((isGmailReview || isGmailDirectSend) && !cleanSubject) {
      marketingStore.pushToast("destructive", "Enter an email subject.");
      return;
    }
    if ((isGmailReview || isGmailDirectSend) && !recipient?.contactEmail) {
      marketingStore.pushToast("destructive", "Selected contact has no email address.");
      return;
    }
    if (isGmailReview && !expectedEmail) {
      marketingStore.pushToast("destructive", "Confirm the recipient expects this email before saving for Gmail review.");
      return;
    }
    setBusy("queue-outreach");
    try {
      if (isGmailDirectSend && recipient?.contactEmail) {
        const res = await marketingStore.api.sendGmailLocal({
          to: recipient.contactEmail,
          subject: cleanSubject,
          bodyText: outreachBody.trim(),
          campaignId: activeCampaignId,
          humanId,
          agentId: selectedAgentId,
          expectedEmail,
        });
        marketingStore.recordGmailReceipt({
          at: marketingStore.nowIso(),
          action: "send",
          ok: res.ok !== false,
          to: recipient.contactEmail,
          subject: cleanSubject,
          mode: typeof res.mode === "string" ? res.mode : "send",
          status: typeof res.status === "string" ? res.status : "sent",
          externalRef: typeof res.externalRef === "string" ? res.externalRef : null,
          threadId: typeof res.threadId === "string" ? res.threadId : null,
          outreachId: typeof res.outreachId === "string" ? res.outreachId : null,
          reason: typeof res.reason === "string" ? res.reason : null,
        });
        marketingStore.pushToast("ok", `Dispatched local Gmail to ${recipient.contactEmail}`);
      } else if (isGmailReview && confirmedRecipient) {
        await marketingStore.api.queueOutreach({
          campaignId: activeCampaignId,
          agentId: selectedAgentId,
          humanId,
          channel: "email",
          delivery: "gmail_review",
          expectedEmail: true,
          expectedRecipient: confirmedRecipient,
          tier: 1,
          subject: cleanSubject,
          bodyText: outreachBody.trim(),
        });
        marketingStore.pushToast("ok", "Saved draft for Local Chrome Gmail review.");
      } else {
        await marketingStore.api.queueOutreach({
          campaignId: activeCampaignId,
          agentId: selectedAgentId,
          humanId,
          channel: outreachChannel,
          delivery: "standard",
          tier: 1,
          subject: cleanSubject || "Partnership inquiry",
          bodyText: outreachBody.trim(),
        });
        marketingStore.pushToast("ok", "Outreach message queued.");
      }
      setOutreachSubject("");
      setOutreachBody("");
      setConfirmedRecipient(null);
      await Promise.all([marketingStore.refreshGmailConnection(), marketingStore.loadWorkspaceData("outreach")]);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Outreach send/queue blocked";
      if (isGmailDirectSend && recipient?.contactEmail) {
        marketingStore.recordGmailReceipt({
          at: marketingStore.nowIso(),
          action: "send",
          ok: false,
          to: recipient.contactEmail,
          subject: cleanSubject,
          mode: "send",
          status: "failed",
          reason: msg,
        });
      }
      marketingStore.pushToast("destructive", msg);
      await marketingStore.refreshGmailConnection();
    } finally {
      setBusy(null);
    }
  };

  const sentCount = outreach.filter((m) => m.status === "sent" || m.status === "delivered" || m.status === "replied").length;
  const repliedCount = outreach.filter((m) => m.status === "replied").length;
  const blockedCount = outreach.filter((m) => m.status === "blocked_stop" || m.status === "blocked_policy").length;
  const filteredOutreach = outreach.filter((m) => {
    const st = String(m.status);
    if (outreachFilter === "pending") return st === "queued" || st === "drafted" || st.startsWith("gmail_");
    if (outreachFilter === "sent") return st === "sent" || st === "delivered";
    if (outreachFilter === "replied") return st === "replied";
    if (outreachFilter === "blocked") return st.startsWith("blocked") || st === "failed" || st === "bounced";
    return true;
  });

  const humanById = new Map(humans.map((h) => [h.id, h]));
  const threadMessages = threadHumanId
    ? outreach.filter((m) => m.humanId === threadHumanId).sort((a, b) => a.createdAt.localeCompare(b.createdAt))
    : [];
  const threadHuman = threadHumanId ? humanById.get(threadHumanId) : undefined;

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Segments aria-label="Outreach pipeline section" value={view} onValueChange={(v) => setView(v as SubView)} options={subViews} />
        <div className="flex flex-wrap items-center gap-2">
          {view !== "vip" && view !== "inbox" ? (
            browserReady ? <Button variant="outline" size="sm" loading={busy === "poll-gmail"} onClick={() => void handlePollGmail()}>Poll Gmail Replies</Button>
              : <Button variant="outline" size="sm" onClick={() => setView("inbox")}>Gmail setup</Button>
          ) : null}
          <Button
            variant="outline"
            size="sm"
            loading={busy === "dispatch"}
            onClick={() => {
              void (async () => {
                setBusy("dispatch");
                try {
                  const res = await marketingStore.api.dispatchOutreach(activeCampaignId || undefined);
                  marketingStore.pushToast("ok", `Dispatched ${res.sent ?? 0} live · ${res.dryRun ?? 0} dry-run`);
                  await Promise.all([marketingStore.refreshGmailConnection(), marketingStore.loadWorkspaceData("outreach")]);
                } catch (err) {
                  marketingStore.pushToast("destructive", err instanceof Error ? err.message : "Dispatch failed");
                } finally {
                  setBusy(null);
                }
              })();
            }}
          >
            Dispatch Pending
          </Button>
        </div>
      </div>

      {view === "inbox" || view === "vip" ? (
        <GmailConnectionPanel>
          <Button variant="outline" size="sm" disabled={!browserReady} loading={busy === "poll-gmail"} onClick={() => void handlePollGmail()}>
            Poll Gmail Replies
          </Button>
        </GmailConnectionPanel>
      ) : null}

      {view === "bd" ? (
        <div className="flex flex-col gap-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-sm font-semibold text-foreground">Venue Business Development Pipeline</h2>
            <div className="flex flex-wrap items-center gap-2">
              <div className="w-44">
                <Select aria-label="Clickwrap contract kind" value={bdContractKind} onValueChange={setBdContractKind} className="h-8 text-xs">
                  {bdContractKinds.map((k) => (
                    <SelectItem key={k.value} value={k.value}>{k.label}</SelectItem>
                  ))}
                </Select>
              </div>
              <Button variant="primary" size="sm" onClick={openCreateBd}>
                New BD Deal
              </Button>
            </div>
          </div>
          <div className="overflow-x-auto rounded-md border border-border bg-card">
            <DataTable
              columns={[
                { key: "venue", label: "Venue" },
                { key: "stage", label: "Stage" },
                { key: "offer", label: "Offer", numeric: true },
                { key: "callback", label: "DTMF Callback" },
                { key: "contract", label: "Contract" },
                { key: "actions", label: "Actions" },
              ]}
              empty={deals.length === 0 ? "No venue BD deals yet. Click New BD Deal to add one." : undefined}
            >
              {deals.map((deal) => {
                const next = nextBdStage[deal.stage];
                return (
                  <TableRow key={deal.id}>
                    <DataCell>
                      <div className="font-medium text-foreground">{deal.venueName}</div>
                      <div className="text-xs text-muted-foreground">
                        {`${deal.vertical} · ${deal.contactEmail ?? deal.businessPhone ?? "no contact"}`}
                      </div>
                      {typeof Reflect.get(deal, "auditDueAt") === "string" && String(Reflect.get(deal, "auditDueAt")).length > 0 ? (
                        <div className="font-mono text-xs text-muted-foreground">
                          {`Audit due ${String(Reflect.get(deal, "auditDueAt")).slice(0, 10)}`}
                        </div>
                      ) : null}
                    </DataCell>
                    <DataCell muted>{humanize(deal.stage)}</DataCell>
                    <DataCell numeric>{formatUsdCents(deal.offeredCents)}</DataCell>
                    <DataCell>
                      {deal.phoneCallbackVerified ? (
                        <StatusMark tone="ok" label="Verified" showLabel />
                      ) : (
                        <Button variant="outline" size="sm" onClick={() => openDtmfModal(deal)}>
                          DTMF Verify
                        </Button>
                      )}
                    </DataCell>
                    <DataCell>
                      {deal.contractHash ? (
                        <span className="font-mono text-xs text-muted-foreground">{deal.contractHash.slice(0, 10)}</span>
                      ) : (
                        <Button
                          variant="outline"
                          size="sm"
                          loading={busy === `contract-${deal.id}`}
                          onClick={() => {
                            void (async () => {
                              setBusy(`contract-${deal.id}`);
                              try {
                                const res = await marketingStore.api.generateBdContract(deal.id, bdContractKind);
                                setContractModal({
                                  venue: deal.venueName,
                                  hash: res.contract?.contractHash ?? "",
                                  text: res.contract?.text ?? res.contract?.termsText ?? JSON.stringify(res.contract ?? {}, null, 2),
                                });
                                marketingStore.pushToast("ok", `Clickwrap contract generated for ${deal.venueName}`);
                                await marketingStore.loadWorkspaceData("outreach");
                              } catch (err) {
                                marketingStore.pushToast("destructive", err instanceof Error ? err.message : "Contract failed");
                              } finally {
                                setBusy(null);
                              }
                            })();
                          }}
                        >
                          Generate
                        </Button>
                      )}
                    </DataCell>
                    <DataCell>
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Button variant="outline" size="sm" onClick={() => openEditBd(deal)}>
                          Edit
                        </Button>
                        {deal.contactEmail ? (
                          <Button
                            variant="outline"
                            size="sm"
                            loading={busy === `bd-email-${deal.id}`}
                            onClick={() => {
                              if (browserReady) {
                                void (async () => {
                                  setBusy(`bd-email-${deal.id}`);
                                  try {
                                    const res = await marketingStore.api.sendBdEmail(deal.id, {
                                      recipientEmail: deal.contactEmail ?? undefined,
                                      mode: "draft",
                                    });
                                    marketingStore.recordGmailReceipt({
                                      at: marketingStore.nowIso(),
                                      action: "bd_draft",
                                      ok: res.ok !== false,
                                      to: deal.contactEmail ?? deal.venueName,
                                      subject: `Partnership inquiry: ${deal.venueName}`,
                                      mode: typeof res.mode === "string" ? res.mode : "draft",
                                      status: typeof res.status === "string" ? res.status : "drafted",
                                      externalRef: typeof res.externalRef === "string" ? res.externalRef : null,
                                      reason: typeof res.reason === "string" ? res.reason : null,
                                    });
                                    marketingStore.pushToast("ok", `Opened local Gmail draft for ${deal.venueName}`);
                                    await Promise.all([marketingStore.refreshGmailConnection(), marketingStore.loadWorkspaceData("outreach")]);
                                  } catch (err) {
                                    const msg = err instanceof Error ? err.message : "BD email blocked";
                                    marketingStore.pushToast("destructive", msg);
                                    if (err instanceof ApiError && err.status === 403) {
                                      return;
                                    }
                                    marketingStore.openLocalGmailWorkspace({
                                      to: deal.contactEmail ?? "",
                                      subject: `Venue partnership inquiry — ${deal.venueName}`,
                                      body: `Hi ${deal.venueName} team, reaching out about hosting a curated ${deal.city.toUpperCase()} gathering with The Network.`,
                                      mode: "gmail_draft",
                                    });
                                  } finally {
                                    setBusy(null);
                                  }
                                })();
                              } else {
                                marketingStore.openLocalGmailWorkspace({
                                  to: deal.contactEmail ?? "",
                                  subject: `Venue partnership inquiry — ${deal.venueName}`,
                                  body: `Hi ${deal.venueName} team, reaching out about hosting a curated ${deal.city.toUpperCase()} gathering with The Network.`,
                                  mode: "gmail_draft",
                                });
                              }
                            }}
                          >
                            Email
                          </Button>
                        ) : null}
                        {next ? (
                          <Button
                            variant="secondary"
                            size="sm"
                            loading={busy === `stage-${deal.id}`}
                            onClick={() => {
                              void (async () => {
                                setBusy(`stage-${deal.id}`);
                                try {
                                  await marketingStore.api.advanceBdStage(deal.id, next);
                                  marketingStore.pushToast("ok", `Advanced ${deal.venueName} to ${humanize(next)}`);
                                  await marketingStore.loadWorkspaceData("outreach");
                                } catch (err) {
                                  marketingStore.pushToast("destructive", err instanceof Error ? err.message : "Stage blocked");
                                } finally {
                                  setBusy(null);
                                }
                              })();
                            }}
                          >
                            {`→ ${humanize(next)}`}
                          </Button>
                        ) : (
                          <StatusMark tone={deal.stage === "closed_lost" ? "destructive" : "ok"} label={humanize(deal.stage)} showLabel />
                        )}
                        {deal.stage === "contracted" || deal.stage === "kit_shipped" || deal.stage === "live" || deal.stage === "audited" ? (
                          <Button
                            variant="outline"
                            size="sm"
                            loading={busy === `sync-${deal.id}`}
                            onClick={() => {
                              void (async () => {
                                setBusy(`sync-${deal.id}`);
                                try {
                                  await marketingStore.api.syncBdVenue(deal.id);
                                  marketingStore.pushToast("ok", `Synced ${deal.venueName} to Core venues`);
                                  await marketingStore.loadWorkspaceData("outreach");
                                } catch (err) {
                                  marketingStore.pushToast("destructive", err instanceof Error ? err.message : "Venue sync failed");
                                } finally {
                                  setBusy(null);
                                }
                              })();
                            }}
                          >
                            Sync Venue
                          </Button>
                        ) : null}
                        {deal.stage !== "closed_lost" && deal.stage !== "audited" ? (
                          <Button
                            variant="ghost"
                            size="sm"
                            loading={busy === `lost-${deal.id}`}
                            onClick={() => {
                              void (async () => {
                                setBusy(`lost-${deal.id}`);
                                try {
                                  await marketingStore.api.advanceBdStage(deal.id, "closed_lost");
                                  marketingStore.pushToast("info", `Marked ${deal.venueName} closed lost`);
                                  await marketingStore.loadWorkspaceData("outreach");
                                } catch (err) {
                                  marketingStore.pushToast("destructive", err instanceof Error ? err.message : "Close lost blocked");
                                } finally {
                                  setBusy(null);
                                }
                              })();
                            }}
                          >
                            Close Lost
                          </Button>
                        ) : null}
                      </div>
                    </DataCell>
                  </TableRow>
                );
              })}
            </DataTable>
          </div>

          <section className="flex flex-col gap-3 rounded-md border border-border bg-card p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="text-sm font-semibold text-foreground">Serialized QR Batches</h2>
              <form className="flex flex-wrap items-center gap-2" onSubmit={(e) => void handleCreateQr(e)}>
                <Input aria-label="QR batch code" placeholder="NYC-SOHO-01" value={qrCode} onChange={(e) => setQrCode(e.target.value)} className="h-8 w-32 text-xs" />
                <Input aria-label="QR destination URL" placeholder="https://ntwrk.party/?ref=venue" value={qrDest} onChange={(e) => setQrDest(e.target.value)} className="h-8 w-48 text-xs" />
                <Input aria-label="Print quantity" type="number" min="10" placeholder="Qty" value={qrQty} onChange={(e) => setQrQty(e.target.value)} className="h-8 w-20 text-xs" />
                <div className="w-40">
                  <Select aria-label="Bind QR batch to BD deal" value={qrDealId} onValueChange={setQrDealId} className="h-8 text-xs">
                    <SelectItem value="none">Unbound</SelectItem>
                    {deals.map((d) => (
                      <SelectItem key={d.id} value={d.id}>{d.venueName}</SelectItem>
                    ))}
                  </Select>
                </div>
                <Button type="submit" variant="primary" size="sm" loading={busy === "create-qr"}>
                  New QR Batch
                </Button>
              </form>
            </div>
            {qrBatches.length === 0 ? (
              <EmptyState title="No QR batches yet." />
            ) : (
              <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
                {qrBatches.map((batch) => {
                  const boundDeal = deals.find((d) => d.id === batch.assignedToId);
                  return (
                    <div key={batch.id} className="flex flex-col gap-2 rounded-md border border-border bg-background p-3 text-xs">
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-mono font-semibold text-foreground">{batch.batchCode}</span>
                        <span className="tabular-nums text-muted-foreground">{`${batch.printQty} printed`}</span>
                      </div>
                      <div className="flex items-baseline justify-between tabular-nums">
                        <span className="text-muted-foreground">{`${batch.scans} scans`}</span>
                        <span className="font-semibold text-ok">{`${batch.verifiedSignups} verified 18+`}</span>
                      </div>
                      <Progress value={batch.verifiedSignups} max={Math.max(1, batch.scans)} aria-label={`QR conversion for ${batch.batchCode}`} className="h-1.5" />
                      {boundDeal ? (
                        <div className="text-muted-foreground">{`Bound: ${boundDeal.venueName}`}</div>
                      ) : deals.length > 0 ? (
                        <Select
                          aria-label={`Bind ${batch.batchCode} to venue`}
                          placeholder="Bind to BD venue…"
                          value=""
                          onValueChange={(dealId) => void handleBindQr(batch.id, dealId)}
                          className="h-7 text-xs"
                        >
                          {deals.map((d) => (
                            <SelectItem key={d.id} value={d.id}>{d.venueName}</SelectItem>
                          ))}
                        </Select>
                      ) : null}
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        </div>
      ) : null}

      {view === "vip" ? (
        <div className="flex flex-col gap-4">
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-sm font-semibold text-foreground">VIP Salons & High-Signal Invites (Local Gmail Primary)</h2>
            <Button variant="primary" size="sm" onClick={openCreateVip}>
              New VIP Prospect
            </Button>
          </div>
          {vips.length === 0 ? (
            <EmptyState title="No VIP prospects yet.">
              <Button variant="primary" size="sm" onClick={openCreateVip}>
                New VIP Prospect
              </Button>
            </EmptyState>
          ) : (
            <div className="grid gap-3 lg:grid-cols-2">
              {vips.map((vip) => {
                const hook = vipHooks[vip.id] ?? "";
                const draftText = vipDraftEdits[vip.id] ?? vip.inviteDraft ?? "";
                const followUpPreview = vipFollowUps[vip.id];
                const dispatchVip = async (mode: "draft" | "send") => {
                  const recipientEmail = (vipEmails[vip.id] ?? vip.contactEmail ?? "").trim();
                  if (mode === "send" && !sendReady) return;
                  if (mode === "draft" && !browserReady) return;
                  if (!recipientEmail) {
                    marketingStore.pushToast("destructive", "Enter a recipient email before dispatching invite.");
                    return;
                  }
                  if (!draftText.trim()) {
                    marketingStore.pushToast("destructive", "Draft the VIP invite first.");
                    return;
                  }
                  setBusy(`vip-${mode}-${vip.id}`);
                  try {
                    const res = await marketingStore.api.sendVipInvite(vip.id, {
                      recipientEmail,
                      body: draftText.trim(),
                      useGmailLocal: true,
                      mode,
                    });
                    const resMode = typeof res.mode === "string" ? res.mode : mode;
                    marketingStore.recordGmailReceipt({
                      at: marketingStore.nowIso(),
                      action: mode === "send" ? "vip_send" : "vip_draft",
                      ok: res.ok !== false,
                      to: recipientEmail,
                      subject: `VIP invite — ${vip.name}`,
                      mode: resMode,
                      status: typeof res.status === "string" ? res.status : mode === "send" ? "sent" : "drafted",
                      externalRef: typeof res.externalRef === "string" ? res.externalRef : null,
                      reason: typeof res.reason === "string" ? res.reason : null,
                    });
                    marketingStore.pushToast(
                      "ok",
                      mode === "send"
                        ? `VIP invite dispatched via ${resMode} to ${vip.name}`
                        : `Opened local Gmail VIP draft for ${vip.name}`,
                    );
                    await Promise.all([marketingStore.refreshGmailConnection(), marketingStore.loadWorkspaceData("outreach")]);
                  } catch (err) {
                    marketingStore.pushToast("destructive", err instanceof Error ? err.message : "VIP dispatch blocked");
                    await marketingStore.refreshGmailConnection();
                  } finally {
                    setBusy(null);
                  }
                };
                return (
                  <div key={vip.id} className="flex flex-col gap-3 rounded-md border border-border bg-card p-4">
                    <div className="flex items-start justify-between gap-2">
                      <div>
                        <div className="text-sm font-semibold text-foreground">{vip.name}</div>
                        <div className="text-xs text-muted-foreground">{`${humanize(vip.archetype)} · ${vip.organization ?? vip.city.toUpperCase()}`}</div>
                      </div>
                      <div className="flex items-center gap-2 text-xs tabular-nums">
                        <span className="font-semibold text-chart-1">{`Score ${vip.prestigeScore}`}</span>
                        <StatusMark tone={vip.status === "onboarded" || vip.status === "replied" ? "ok" : "primary"} label={humanize(vip.status)} showLabel />
                        <Button variant="outline" size="sm" onClick={() => openEditVip(vip)}>Edit</Button>
                      </div>
                    </div>
                    <form
                      className="flex items-center gap-2"
                      onSubmit={(e) => {
                        e.preventDefault();
                        void (async () => {
                          setBusy(`vip-${vip.id}`);
                          try {
                            await marketingStore.api.draftVipInvite(vip.id, hook);
                            setVipDraftEdits((prev) => {
                              const next = { ...prev };
                              delete next[vip.id];
                              return next;
                            });
                            marketingStore.pushToast("ok", `Drafted salon invite for ${vip.name}`);
                            await marketingStore.loadWorkspaceData("outreach");
                          } catch (err) {
                            marketingStore.pushToast("destructive", err instanceof Error ? err.message : "Invite validation failed");
                          } finally {
                            setBusy(null);
                          }
                        })();
                      }}
                    >
                      <Input
                        aria-label={`Proof-of-work hook for ${vip.name}`}
                        placeholder="Specific 1-line public achievement hook (14+ chars)"
                        value={hook}
                        onChange={(e) => setVipHooks((prev) => ({ ...prev, [vip.id]: e.target.value }))}
                        className="h-8 text-xs"
                      />
                      <Button type="submit" variant="primary" size="sm" loading={busy === `vip-${vip.id}`}>
                        Draft Invite
                      </Button>
                    </form>
                    {vip.inviteDraft || vipDraftEdits[vip.id] !== undefined ? (
                      <Textarea
                        aria-label={`Editable invite draft for ${vip.name}`}
                        value={draftText}
                        onChange={(e) => setVipDraftEdits((prev) => ({ ...prev, [vip.id]: e.target.value }))}
                        className="min-h-24 text-xs"
                      />
                    ) : null}
                    <form
                      className="flex flex-wrap items-center gap-2"
                      onSubmit={(e) => {
                        e.preventDefault();
                        void dispatchVip("send");
                      }}
                    >
                      <Input
                        aria-label={`Contact email for ${vip.name}`}
                        placeholder="vip@company.com"
                        value={vipEmails[vip.id] ?? vip.contactEmail ?? ""}
                        onChange={(e) => setVipEmails((prev) => ({ ...prev, [vip.id]: e.target.value }))}
                        className="h-8 flex-1 text-xs"
                      />
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={!draftText.trim() || !browserReady}
                        loading={busy === `vip-draft-${vip.id}`}
                        onClick={() => void dispatchVip("draft")}
                      >
                        Open Gmail Draft
                      </Button>
                      <Button type="submit" variant="primary" size="sm" disabled={!draftText.trim() || !sendReady} loading={busy === `vip-send-${vip.id}`}>
                        Send via Local Gmail
                      </Button>
                      {vip.status === "invited" ? (
                        <Button
                          type="button"
                          variant="secondary"
                          size="sm"
                          loading={busy === `vip-fu-${vip.id}`}
                          onClick={() => {
                            void (async () => {
                              setBusy(`vip-fu-${vip.id}`);
                              try {
                                const res = await marketingStore.api.followUpVip(vip.id, {
                                  send: sendReady,
                                  mode: sendReady ? "send" : "draft",
                                });
                                const followupObj =
                                  res.followup && typeof res.followup === "object" && !Array.isArray(res.followup)
                                    ? (res.followup as Record<string, unknown>)
                                    : null;
                                const body =
                                  typeof followupObj?.body === "string"
                                    ? followupObj.body
                                    : typeof res.body === "string"
                                      ? res.body
                                      : typeof res.draft === "string"
                                        ? res.draft
                                        : typeof res.followUp === "string"
                                          ? res.followUp
                                          : "";
                                if (body) setVipFollowUps((prev) => ({ ...prev, [vip.id]: body }));
                                marketingStore.pushToast(
                                  "ok",
                                  sendReady
                                    ? `Sent Day-14 follow-up to ${vip.name}`
                                    : `Prepared Day-14 follow-up draft for ${vip.name}`,
                                );
                                await Promise.all([marketingStore.refreshGmailConnection(), marketingStore.loadWorkspaceData("outreach")]);
                              } catch (err) {
                                marketingStore.pushToast("destructive", err instanceof Error ? err.message : "Follow-up blocked");
                              } finally {
                                setBusy(null);
                              }
                            })();
                          }}
                        >
                          Day-14 Follow-Up
                        </Button>
                      ) : null}
                    </form>
                    {!browserReady || !sendReady ? (
                      <div className="text-xs text-muted-foreground">
                        {!browserReady
                          ? "Verify Local Chrome connection above to open drafts or send."
                          : "Draft-only mode — use Open Gmail Draft, or enable MARKETING_GMAIL_SEND_ENABLED=1 for direct send."}
                      </div>
                    ) : null}
                    {followUpPreview ? (
                      <p className="rounded-sm bg-muted/50 p-2 text-xs whitespace-pre-wrap text-foreground">
                        {`Day-14 Follow-Up:\n${followUpPreview}`}
                      </p>
                    ) : null}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      ) : null}

      {view === "video" ? (
        <div className="flex flex-col gap-3">
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-sm font-semibold text-foreground">Video Factory & FTC Script Linter</h2>
            <Button variant="primary" size="sm" onClick={openCreateVideo}>
              New Video Asset
            </Button>
          </div>
          {videos.length === 0 ? (
            <EmptyState title="No video assets yet.">
              <Button variant="primary" size="sm" onClick={openCreateVideo}>
                New Video Asset
              </Button>
            </EmptyState>
          ) : (
            videos.map((asset) => {
              const lint = videoLints[asset.id];
              const next = nextVideoStage[asset.stage];
              const approvesPublication = next === "published";
              return (
                <div key={asset.id} className="flex flex-col gap-2 rounded-md border border-border bg-card p-4">
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-sm font-semibold text-foreground">{asset.title}</span>
                        <StatusMark tone={asset.stage === "killed" ? "destructive" : asset.stage === "measured" || asset.stage === "published" ? "ok" : "primary"} label={humanize(asset.stage)} showLabel />
                        {asset.platform ? <span className="text-xs text-muted-foreground">{humanize(asset.platform)}</span> : null}
                      </div>
                      <div className="text-xs text-muted-foreground">{asset.hook}</div>
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="text-xs tabular-nums text-muted-foreground">{`${asset.views.toLocaleString("en-US")} views · ${asset.retention3sPct}% 3s · ${asset.signups} signups`}</span>
                      <StatusMark
                        tone={asset.ftcDisclosed || asset.sponsored === false ? "ok" : "warn"}
                        label={asset.ftcDisclosed ? "FTC #Ad" : asset.sponsored === false ? "Organic" : "Missing FTC"}
                        showLabel
                      />
                      <Button variant="outline" size="sm" onClick={() => openEditVideo(asset)}>
                        Edit
                      </Button>
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={() => {
                          setMetricsVideo(asset);
                          setMetricsViews(String(asset.views));
                          setMetricsRet3s(String(asset.retention3sPct));
                          setMetricsSignups(String(asset.signups));
                        }}
                      >
                        72h Metrics
                      </Button>
                      <Button variant="outline" size="sm" loading={busy === `lint-${asset.id}`} onClick={() => void handleLintVideo(asset)}>
                        Lint Script
                      </Button>
                      {next ? (
                        <Button
                          variant="secondary"
                          size="sm"
                          loading={busy === `vstage-${asset.id}`}
                          onClick={() => {
                            void (async () => {
                              setBusy(`vstage-${asset.id}`);
                              try {
                                await marketingStore.api.advanceVideoStage(asset.id, next, approvesPublication ? { qaApproved: true } : undefined);
                                marketingStore.pushToast("ok", `Advanced "${asset.title}" to ${humanize(next)}`);
                                await marketingStore.loadWorkspaceData("outreach");
                              } catch (err) {
                                marketingStore.pushToast("destructive", err instanceof Error ? err.message : "Stage advance blocked");
                              } finally {
                                setBusy(null);
                              }
                            })();
                          }}
                        >
                          {approvesPublication ? "Approve and mark published" : `→ ${humanize(next)}`}
                        </Button>
                      ) : null}
                    </div>
                  </div>
                  <p className="rounded-sm bg-muted/40 p-2 text-xs whitespace-pre-wrap text-muted-foreground">{asset.script}</p>
                  {lint ? (
                    <div className="flex flex-col gap-1 rounded-sm border border-border bg-background p-2 text-xs">
                      <StatusMark tone={lint.pass ? "ok" : "destructive"} label={lint.pass ? "Script lint passed" : "Script lint failed"} showLabel />
                      {lint.errors.map((err) => (
                        <div key={err} className="text-destructive">{err}</div>
                      ))}
                      {lint.warnings.map((warn) => (
                        <div key={warn} className="text-warn">{warn}</div>
                      ))}
                    </div>
                  ) : null}
                </div>
              );
            })
          )}
        </div>
      ) : null}

      {view === "inbox" ? (
        <div className="flex flex-col gap-4">
          <KpiGrid className="lg:grid-cols-4">
            <Kpi label="Total Outreach" value={outreach.length} />
            <Kpi label="Sent & Delivered" value={sentCount} tone="ok" />
            <Kpi label="Replies" value={repliedCount} tone={repliedCount > 0 ? "ok" : undefined} />
            <Kpi label="Blocked (STOP/Policy)" value={blockedCount} tone={blockedCount > 0 ? "warn" : undefined} />
          </KpiGrid>

          <section className="flex flex-col gap-2.5 rounded-md border border-border bg-card p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="text-sm font-semibold text-foreground">Compose & Dispatch Outreach</h2>
                {isEmailChannel ? (
                  <Segments
                    aria-label="Recipient input mode"
                    value={recipientMode}
                    onValueChange={(mode) => {
                      setRecipientMode(mode as RecipientMode);
                      setConfirmedRecipient(null);
                    }}
                    options={[
                      { value: "contact", label: "Existing Contact" },
                      { value: "direct", label: "Direct / Self Email" },
                    ]}
                  />
                ) : null}
                {isEmailChannel && s.gmailStatus?.account ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() => {
                      setRecipientMode("direct");
                      setOutreachChannel("gmail_local");
                      setDirectEmail(s.gmailStatus?.account ?? "");
                      if (!outreachSubject.trim()) setOutreachSubject("Local Gmail self-test");
                    }}
                  >
                    {`Use my Gmail (${s.gmailStatus.account})`}
                  </Button>
                ) : null}
              </div>
              {isEmailChannel ? (
                <Segments
                  aria-label="Local Gmail delivery mode"
                  value={deliveryMode}
                  onValueChange={(mode) => {
                    setDeliveryMode(mode as DeliveryMode);
                    setConfirmedRecipient(null);
                  }}
                  options={[
                    { value: "gmail_draft", label: "Prepare Gmail draft" },
                    { value: "gmail_send", label: "Send via Local Gmail" },
                    { value: "standard", label: "Queue Standard" },
                  ]}
                />
              ) : null}
            </div>
            <form className="flex flex-col gap-2" onSubmit={(e) => void handleQueueOutreach(e)}>
              <div className="grid gap-2 sm:grid-cols-4">
                {isDirectEmailMode ? (
                  <Input
                    aria-label="Direct recipient email"
                    placeholder={s.gmailStatus?.account ?? "you@gmail.com"}
                    value={directEmail}
                    onChange={(e) => setDirectEmail(e.target.value)}
                    className="h-8 text-xs"
                  />
                ) : (
                  <Select
                    aria-label="Contact"
                    placeholder="Select a contact"
                    value={humanId || ""}
                    onValueChange={(id) => {
                      setOutreachHumanId(id);
                      setConfirmedRecipient(null);
                    }}
                    className="h-8 text-xs"
                  >
                    {humans.map((human) => (
                      <SelectItem key={human.id} value={human.id} disabled={(isGmailReview || isGmailDirectSend) && !human.contactEmail}>
                        {`${human.displayLabel} (${human.role})${human.contactEmail ? ` · ${human.contactEmail}` : ""}`}
                      </SelectItem>
                    ))}
                  </Select>
                )}
                <Select
                  aria-label="Channel"
                  value={outreachChannel}
                  onValueChange={(channel) => {
                    setOutreachChannel(channel);
                    if (channel !== "gmail_local" && channel !== "email") setRecipientMode("contact");
                    setConfirmedRecipient(null);
                  }}
                  className="h-8 text-xs"
                >
                  {outreachChannels.map((ch) => (
                    <SelectItem key={ch.value} value={ch.value}>{ch.label}</SelectItem>
                  ))}
                </Select>
                <Select
                  aria-label="Sending agent"
                  value={selectedAgentId}
                  onValueChange={setOutreachAgentId}
                  className="h-8 text-xs"
                >
                  {agents.map((ag) => (
                    <SelectItem key={ag.id} value={ag.id}>{ag.displayName}</SelectItem>
                  ))}
                </Select>
                <Input
                  aria-label="Subject"
                  placeholder="Subject"
                  value={outreachSubject}
                  onChange={(e) => {
                    setOutreachSubject(e.target.value);
                    setConfirmedRecipient(null);
                  }}
                  className="h-8 text-xs"
                />
              </div>
              <Textarea
                aria-label="Outreach message body"
                placeholder={
                  isGmailReview && !isDirectEmailMode
                    ? "Write the operational update the recipient expects..."
                    : isEmailChannel
                      ? "Write your email — CAN-SPAM AI disclosure, postal address, and unsubscribe footer are auto-appended."
                      : "Write your outreach message..."
                }
                value={outreachBody}
                onChange={(e) => {
                  setOutreachBody(e.target.value);
                  setConfirmedRecipient(null);
                }}
              />
              {isEmailChannel ? (
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
                  <span>
                    {isGmailDirectSend && !browserReady
                      ? "Verify Local Chrome connection above before sending."
                      : isGmailDirectSend && !sendReady
                        ? "Direct send is off (drafts only) — switch to Prepare Gmail draft, or enable MARKETING_GMAIL_SEND_ENABLED=1 + allowlist."
                        : isDirectEmailMode && isGmailReview && !browserReady
                          ? "Verify Local Chrome connection above before opening a Chrome draft."
                          : "Auto-appended CAN-SPAM footer: AI disclosure · physical postal address · signed one-click unsubscribe + Reply STOP."}
                  </span>
                </div>
              ) : null}
              <div className="flex flex-wrap items-center justify-end gap-2">
                {isGmailReview && !isDirectEmailMode ? (
                  <Label className="mr-auto text-xs">
                    <Checkbox
                      checked={expectedEmail}
                      disabled={!recipient?.contactEmail}
                      onCheckedChange={(checked) => setConfirmedRecipient(checked === true ? (recipient?.contactEmail ?? null) : null)}
                    />
                    {`${recipient?.contactEmail ?? "The recipient"} expects this operational email.`}
                  </Label>
                ) : null}
                <Button
                  type="submit"
                  variant="primary"
                  size="sm"
                  loading={busy === "queue-outreach"}
                  disabled={
                    isDirectEmailMode
                      ? (isGmailDirectSend ? !sendReady : !browserReady) || !effectiveDirectTo || !outreachSubject.trim() || !outreachBody.trim()
                      : (isGmailReview && (!gmailEnabled || !expectedEmail || !outreachSubject.trim() || !outreachBody.trim())) ||
                        (isGmailDirectSend && !sendReady)
                  }
                >
                  {isDirectEmailMode
                    ? isGmailDirectSend
                      ? "Send Locally via Gmail"
                      : "Open Draft in Chrome"
                    : isGmailDirectSend
                      ? "Send Locally via Gmail"
                      : isGmailReview
                        ? "Save for Chrome Draft"
                        : "Queue Message"}
                </Button>
              </div>
            </form>
          </section>

          {s.lastGmailReceipt ? (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-card px-3 py-2 text-xs">
              <div className="flex flex-wrap items-center gap-2">
                <StatusMark
                  tone={s.lastGmailReceipt.ok ? "ok" : "destructive"}
                  label={`Last Gmail ${humanize(s.lastGmailReceipt.action)} · ${humanize(s.lastGmailReceipt.status ?? s.lastGmailReceipt.mode ?? "done")}`}
                  showLabel
                />
                <span className="font-mono text-foreground">{s.lastGmailReceipt.to}</span>
                {s.lastGmailReceipt.externalRef || s.lastGmailReceipt.threadId ? (
                  <a
                    href={gmailThreadHref(s.lastGmailReceipt.threadId ?? s.lastGmailReceipt.externalRef) ?? "#"}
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
                {formatShortTime(s.lastGmailReceipt.at)}
              </time>
            </div>
          ) : null}

          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-sm font-semibold text-foreground">{`Outreach Log (${filteredOutreach.length})`}</h2>
            <Segments
              aria-label="Filter outreach by status"
              value={outreachFilter}
              onValueChange={(v) => setOutreachFilter(v as OutreachFilter)}
              options={[
                { value: "all", label: "All" },
                { value: "pending", label: "Pending / Draft" },
                { value: "sent", label: "Sent" },
                { value: "replied", label: "Replied" },
                { value: "blocked", label: "Blocked / Failed" },
              ]}
            />
          </div>

          <div className="overflow-x-auto rounded-md border border-border bg-card">
            <DataTable
              columns={[
                { key: "channel", label: "Channel & Dir" },
                { key: "recipient", label: "Recipient" },
                { key: "subject", label: "Subject & Summary" },
                { key: "status", label: "Status" },
                { key: "actions", label: "Actions" },
              ]}
              empty={filteredOutreach.length === 0 ? "No outreach messages match this filter." : undefined}
            >
              {filteredOutreach.map((msg) => {
                const contact = humanById.get(msg.humanId);
                const isGmailRow = msg.channel === "gmail_local" || msg.channel === "email" || Boolean(msg.gmailRecipient) || msg.status.startsWith("gmail_");
                const threadLink = isGmailRow ? gmailThreadHref(msg.externalRef) : null;
                return (
                  <TableRow key={msg.id}>
                    <DataCell>
                      <div className="font-medium text-foreground">{humanize(msg.channel)}</div>
                      <div className="text-xs text-muted-foreground">{humanize(msg.direction ?? "outbound")}</div>
                    </DataCell>
                    <DataCell>
                      <div className="max-w-36 truncate text-xs font-medium text-foreground">
                        {contact?.displayLabel ?? msg.gmailRecipient ?? msg.humanId.slice(0, 12)}
                      </div>
                      {msg.gmailRecipient || contact?.contactEmail ? (
                        <div className="max-w-36 truncate text-xs text-muted-foreground">{msg.gmailRecipient ?? contact?.contactEmail}</div>
                      ) : null}
                    </DataCell>
                    <DataCell>
                      <div className="max-w-xs truncate font-medium text-foreground">{msg.subject ?? "(no subject)"}</div>
                      <div className="max-w-xs truncate text-xs text-muted-foreground">{msg.bodySummary}</div>
                      <div className="mt-0.5 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                        <span>{formatShortTime(msg.sentAt ?? msg.createdAt)}</span>
                        {msg.externalRef ? (
                          threadLink ? (
                            <a href={threadLink} target="_blank" rel="noreferrer" className="font-mono text-primary underline">
                              {msg.externalRef.slice(0, 24)}
                            </a>
                          ) : (
                            <span className="font-mono">{msg.externalRef.slice(0, 24)}</span>
                          )
                        ) : null}
                        {msg.leakCheckPass === false ? (
                          <StatusMark tone="destructive" label="Leak check failed" showLabel />
                        ) : null}
                      </div>
                    </DataCell>
                    <DataCell>
                      <StatusMark
                        tone={msg.status === "replied" || msg.status === "delivered" || msg.status === "sent" ? "ok" : msg.status.startsWith("blocked") || msg.status === "failed" || msg.status === "bounced" ? "destructive" : "neutral"}
                        label={gmailStatusLabels[msg.status] ?? humanize(msg.status)}
                        showLabel
                      />
                    </DataCell>
                    <DataCell>
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Button variant="ghost" size="sm" onClick={() => setThreadHumanId(msg.humanId)}>
                          Thread
                        </Button>
                        {isGmailRow ? (
                          <GmailDraftActions message={msg} gmailEnabled={gmailEnabled} browserReady={browserReady} sendReady={sendReady} />
                        ) : s.simEnabled ? (
                          simReplyTarget === msg.id ? (
                            <form
                              className="flex items-center gap-1"
                              onSubmit={(e) => {
                                e.preventDefault();
                                if (!simReplyText.trim()) return;
                                void (async () => {
                                  const matchedAgent = agents.find((a) => a.id === msg.agentId);
                                  const persona = matchedAgent?.personaId ?? "sloane";
                                  await marketingStore.sendSimCommand(
                                    {
                                      type: "reply_as_brand",
                                      persona,
                                      prospectId: msg.humanId || msg.id,
                                      text: simReplyText.trim(),
                                    },
                                    "Sent simulated brand reply",
                                  );
                                  setSimReplyTarget(null);
                                  setSimReplyText("");
                                })();
                              }}
                            >
                              <Input aria-label="Brand reply text" value={simReplyText} onChange={(e) => setSimReplyText(e.target.value)} className="h-7 w-40 text-xs" />
                              <Button type="submit" variant="primary" size="sm" disabled={!simReplyText.trim()}>Send</Button>
                              <Button type="button" variant="ghost" size="sm" onClick={() => { setSimReplyTarget(null); setSimReplyText(""); }}>Cancel</Button>
                            </form>
                          ) : (
                            <Button variant="outline" size="sm" onClick={() => setSimReplyTarget(msg.id)}>
                              Sim Reply
                            </Button>
                          )
                        ) : null}
                      </div>
                    </DataCell>
                  </TableRow>
                );
              })}
            </DataTable>
          </div>
        </div>
      ) : null}

      {view === "ads" ? (
        <div className="flex flex-col gap-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-col gap-0.5">
              <h2 className="text-sm font-semibold text-foreground">Paid Ads Control</h2>
              <p className="text-xs text-muted-foreground">
                Launch, pause, or resume paid acquisition campaigns across Meta, Google, TikTok, Reddit, and X.
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Button variant="outline" size="sm" onClick={() => setConvDialogOpen(true)}>
                Test Conversion
              </Button>
              <Button variant="outline" size="sm" onClick={() => void marketingStore.loadWorkspaceData("outreach")}>
                Refresh
              </Button>
              <Button
                variant="primary"
                size="sm"
                onClick={() => {
                  setAdCity(s.selectedCity || "nyc");
                  setAdDialogOpen(true);
                }}
              >
                New Ad Campaign
              </Button>
            </div>
          </div>

          {adAdapters.length > 0 ? (
            <div className="flex flex-wrap items-center gap-2 rounded-md border border-border bg-card px-3 py-2 text-xs">
              <span className="font-medium text-muted-foreground">Ad Platforms:</span>
              {adAdapters.map((aa) => (
                <div key={aa.platform} className="flex items-center gap-1.5 rounded-sm border border-border bg-background px-2 py-1">
                  <span className="font-medium text-foreground">{humanize(aa.platform)}</span>
                  <StatusMark
                    tone={aa.configured && !aa.mockMode ? "ok" : aa.mockMode ? "warn" : "neutral"}
                    label={aa.mockMode ? "Mock HTTP" : aa.configured ? "Live ready" : "Dry-run"}
                    showLabel
                  />
                </div>
              ))}
            </div>
          ) : null}

          <div className="overflow-x-auto rounded-md border border-border bg-card">
            <DataTable
              columns={[
                { key: "name", label: "Campaign" },
                { key: "platform", label: "Platform" },
                { key: "target", label: "App & City" },
                { key: "budget", label: "Daily Budget", numeric: true },
                { key: "status", label: "Status" },
                { key: "actions", label: "Controls" },
              ]}
              empty={adCampaigns.length === 0 ? "No paid ad campaigns created yet." : undefined}
            >
              {adCampaigns.map((camp) => {
                const isPaused = camp.status === "paused";
                const isFailed = camp.status === "failed" || camp.status === "error";
                const ref = camp.externalRef ?? camp.externalCampaignId ?? null;
                const accountId = typeof camp.metadata?.accountId === "string" ? camp.metadata.accountId : null;
                const reason =
                  typeof camp.metadata?.lastReason === "string"
                    ? camp.metadata.lastReason
                    : typeof camp.metadata?.reason === "string"
                      ? camp.metadata.reason
                      : null;
                return (
                  <TableRow key={camp.id}>
                    <DataCell>
                      <div className="font-medium text-foreground">{camp.name}</div>
                      {camp.destinationUrl ? (
                        <div className="max-w-56 truncate font-mono text-xs text-muted-foreground" title={camp.destinationUrl}>
                          {camp.destinationUrl}
                        </div>
                      ) : null}
                      {ref || accountId ? (
                        <div className="font-mono text-xs text-muted-foreground">
                          {[accountId ? `acct:${accountId}` : null, ref ? `ref:${ref}` : null].filter(Boolean).join(" · ")}
                        </div>
                      ) : null}
                      {reason && isFailed ? (
                        <div className="max-w-64 truncate text-xs text-destructive" title={reason}>
                          {reason}
                        </div>
                      ) : null}
                    </DataCell>
                    <DataCell>{humanize(camp.platform)}</DataCell>
                    <DataCell muted>{`${camp.appId} · ${camp.city.toUpperCase()}`}</DataCell>
                    <DataCell numeric>{formatUsdCents(camp.dailyBudgetCents)}</DataCell>
                    <DataCell>
                      <StatusMark
                        tone={camp.status === "active" ? "ok" : isFailed ? "destructive" : "warn"}
                        label={humanize(camp.status)}
                        showLabel
                      />
                    </DataCell>
                    <DataCell>
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={isFailed}
                        loading={busy === `ad-${camp.id}`}
                        onClick={() => void handleToggleAdCampaign(camp)}
                      >
                        {isPaused ? "Resume" : "Pause"}
                      </Button>
                    </DataCell>
                  </TableRow>
                );
              })}
            </DataTable>
          </div>
        </div>
      ) : null}

      <Dialog open={adDialogOpen} onOpenChange={setAdDialogOpen}>
        <DialogContent>
          <DialogTitle>Create Paid Ad Campaign</DialogTitle>
          <form className="flex flex-col gap-2.5" onSubmit={(e) => void handleCreateAdCampaign(e)}>
            <div className="flex flex-col gap-1">
              <Label htmlFor="ad-name" className="text-xs">Campaign Name</Label>
              <Input
                id="ad-name"
                placeholder="NYC Friends Launch"
                value={adName}
                onChange={(e) => setAdName(e.target.value)}
                className="h-8 text-xs"
              />
            </div>
            <div className="grid grid-cols-2 gap-2">
              <div className="flex flex-col gap-1">
                <Label className="text-xs">Platform</Label>
                <Select aria-label="Ad platform" value={adPlatform} onValueChange={(v) => setAdPlatform(v as AdPlatform)} className="h-8 text-xs">
                  {adPlatforms.map((p) => (
                    <SelectItem key={p.value} value={p.value}>{p.label}</SelectItem>
                  ))}
                </Select>
              </div>
              <div className="flex flex-col gap-1">
                <Label className="text-xs">App</Label>
                <Select aria-label="Ad target app" value={adAppId} onValueChange={setAdAppId} className="h-8 text-xs">
                  {adAppOptions.map((opt) => (
                    <SelectItem key={opt.value} value={opt.value}>{opt.label}</SelectItem>
                  ))}
                </Select>
              </div>
            </div>
            <div className="grid grid-cols-2 gap-2">
              <div className="flex flex-col gap-1">
                <Label htmlFor="ad-city" className="text-xs">City</Label>
                <Input id="ad-city" placeholder="nyc" value={adCity} onChange={(e) => setAdCity(e.target.value)} className="h-8 text-xs" />
              </div>
              <div className="flex flex-col gap-1">
                <Label htmlFor="ad-budget" className="text-xs">Daily Budget ($)</Label>
                <Input id="ad-budget" type="number" min="1" value={adDailyUsd} onChange={(e) => setAdDailyUsd(e.target.value)} className="h-8 text-xs" />
              </div>
            </div>
            <div className="grid grid-cols-2 gap-2">
              <div className="flex flex-col gap-1">
                <Label htmlFor="ad-dest" className="text-xs">Destination URL</Label>
                <Input id="ad-dest" placeholder="https://ntwrk.party" value={adDestUrl} onChange={(e) => setAdDestUrl(e.target.value)} className="h-8 text-xs" />
              </div>
              <div className="flex flex-col gap-1">
                <Label htmlFor="ad-account" className="text-xs">Ad Account ID (optional)</Label>
                <Input id="ad-account" placeholder="act_12345" value={adAccountId} onChange={(e) => setAdAccountId(e.target.value)} className="h-8 text-xs" />
              </div>
            </div>
            <div className="flex flex-col gap-1">
              <Label htmlFor="ad-copy" className="text-xs">Ad Copy (optional)</Label>
              <Textarea id="ad-copy" placeholder="Curated in-person NYC introductions for verified 18+ locals." value={adCopy} onChange={(e) => setAdCopy(e.target.value)} />
            </div>
            <div className="flex justify-end gap-2">
              <Button type="button" variant="outline" size="sm" onClick={() => setAdDialogOpen(false)}>Cancel</Button>
              <Button type="submit" variant="primary" size="sm" loading={busy === "create-ad"}>Create Campaign</Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>

      <Dialog open={convDialogOpen} onOpenChange={setConvDialogOpen}>
        <DialogContent>
          <DialogTitle>Send Test Ad Conversion</DialogTitle>
          <form className="flex flex-col gap-2.5" onSubmit={(e) => void handleSendTestConversion(e)}>
            <div className="grid grid-cols-2 gap-2">
              <div className="flex flex-col gap-1">
                <Label className="text-xs">Platform</Label>
                <Select aria-label="Conversion platform" value={convPlatform} onValueChange={(v) => setConvPlatform(v as AdPlatform)} className="h-8 text-xs">
                  {adPlatforms.map((p) => (
                    <SelectItem key={p.value} value={p.value}>{p.label}</SelectItem>
                  ))}
                </Select>
              </div>
              <div className="flex flex-col gap-1">
                <Label htmlFor="conv-val" className="text-xs">Value ($)</Label>
                <Input id="conv-val" type="number" min="0" value={convValueUsd} onChange={(e) => setConvValueUsd(e.target.value)} className="h-8 text-xs" />
              </div>
            </div>
            <div className="flex flex-col gap-1">
              <Label htmlFor="conv-event" className="text-xs">Event Name</Label>
              <Input id="conv-event" placeholder="CompleteRegistration" value={convEventName} onChange={(e) => setConvEventName(e.target.value)} className="h-8 text-xs" />
            </div>
            <div className="flex justify-end gap-2">
              <Button type="button" variant="outline" size="sm" onClick={() => setConvDialogOpen(false)}>Cancel</Button>
              <Button type="submit" variant="primary" size="sm" loading={busy === "send-ad-conv"}>Forward Conversion</Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>

      <Dialog open={dtmfDeal !== null} onOpenChange={(open) => !open && setDtmfDeal(null)}>
        <DialogContent>
          <DialogTitle>{dtmfDeal ? `DTMF Callback: ${dtmfDeal.venueName}` : "DTMF Callback"}</DialogTitle>
          <div className="flex flex-col gap-3">
            <form className="flex items-center gap-2" onSubmit={(e) => void handleIssueDtmf(e)}>
              <Input aria-label="Venue business phone" value={dtmfPhone} onChange={(e) => setDtmfPhone(e.target.value)} className="h-9 text-sm" />
              <Button type="submit" variant="outline" size="sm" loading={busy === "dtmf-issue"}>
                Call & Issue PIN
              </Button>
            </form>
            {dtmfChallengePinHint ? (
              <div className="rounded-sm bg-muted/60 px-2.5 py-1.5 font-mono text-xs text-muted-foreground">
                {`Sandbox DTMF PIN: ${dtmfChallengePinHint}`}
              </div>
            ) : null}
            <form className="flex items-center gap-2" onSubmit={(e) => void handleVerifyDtmf(e)}>
              <Input
                aria-label="DTMF PIN"
                placeholder="Enter spoken 6-digit PIN"
                inputMode="numeric"
                maxLength={6}
                pattern="\d{6}"
                value={dtmfPin}
                onChange={(e) => setDtmfPin(e.target.value.replace(/\D/g, "").slice(0, 6))}
                className="h-9 font-mono text-sm"
              />
              <Button type="submit" variant="primary" size="sm" loading={busy === "dtmf-verify"}>
                Verify PIN
              </Button>
            </form>
          </div>
        </DialogContent>
      </Dialog>

      <Dialog open={bdDialogOpen} onOpenChange={setBdDialogOpen}>
        <DialogContent>
          <DialogTitle>{editingDeal ? `Edit BD Deal: ${editingDeal.venueName}` : "Create BD Venue Deal"}</DialogTitle>
          <form className="flex flex-col gap-2.5" onSubmit={(e) => void handleSaveBd(e)}>
            <div className="flex flex-col gap-1">
              <Label htmlFor="bd-venue" className="text-xs">Venue Name</Label>
              <Input id="bd-venue" placeholder="Death & Co" value={bdVenue} onChange={(e) => setBdVenue(e.target.value)} className="h-8 text-xs" />
            </div>
            <div className="grid grid-cols-2 gap-2">
              <div className="flex flex-col gap-1">
                <Label className="text-xs">Vertical</Label>
                <Select aria-label="Venue vertical" value={bdVertical} onValueChange={setBdVertical} className="h-8 text-xs">
                  {bdVerticals.map((v) => <SelectItem key={v.value} value={v.value}>{v.label}</SelectItem>)}
                </Select>
              </div>
              <div className="flex flex-col gap-1">
                <Label htmlFor="bd-offer" className="text-xs">Offer ($)</Label>
                <Input id="bd-offer" type="number" min="0" value={bdOfferUsd} onChange={(e) => setBdOfferUsd(e.target.value)} className="h-8 text-xs" />
              </div>
            </div>
            <div className="grid grid-cols-2 gap-2">
              <div className="flex flex-col gap-1">
                <Label htmlFor="bd-email" className="text-xs">Contact Email</Label>
                <Input id="bd-email" placeholder="gm@venue.com" value={bdEmail} onChange={(e) => setBdEmail(e.target.value)} className="h-8 text-xs" />
              </div>
              <div className="flex flex-col gap-1">
                <Label htmlFor="bd-phone" className="text-xs">Business Phone</Label>
                <Input id="bd-phone" placeholder="+12125550199" value={bdPhone} onChange={(e) => setBdPhone(e.target.value)} className="h-8 text-xs" />
              </div>
            </div>
            <div className="flex flex-col gap-1">
              <Label htmlFor="bd-notes" className="text-xs">Notes</Label>
              <Textarea id="bd-notes" value={bdNotes} onChange={(e) => setBdNotes(e.target.value)} />
            </div>
            <div className="flex justify-end gap-2">
              <Button type="button" variant="outline" size="sm" onClick={() => setBdDialogOpen(false)}>Cancel</Button>
              <Button type="submit" variant="primary" size="sm" loading={busy === "save-bd"}>Save Deal</Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>

      <Dialog open={contractModal !== null} onOpenChange={(open) => !open && setContractModal(null)}>
        <DialogContent>
          <DialogTitle>{contractModal ? `Clickwrap Contract: ${contractModal.venue}` : "Contract"}</DialogTitle>
          {contractModal ? (
            <div className="flex flex-col gap-2 text-xs">
              <div className="font-mono text-muted-foreground">{`Hash: ${contractModal.hash}`}</div>
              <pre className="max-h-72 overflow-auto rounded-sm border border-border bg-muted/40 p-2 font-mono whitespace-pre-wrap text-foreground">
                {contractModal.text}
              </pre>
            </div>
          ) : null}
        </DialogContent>
      </Dialog>

      <Dialog open={vipDialogOpen} onOpenChange={setVipDialogOpen}>
        <DialogContent>
          <DialogTitle>{editingVip ? `Edit VIP: ${editingVip.name}` : "Create VIP Prospect"}</DialogTitle>
          <form className="flex flex-col gap-2.5" onSubmit={(e) => void handleSaveVip(e)}>
            <div className="flex flex-col gap-1">
              <Label htmlFor="vip-name" className="text-xs">Full Name</Label>
              <Input id="vip-name" placeholder="Dr. Maya Lin" value={vipName} onChange={(e) => setVipName(e.target.value)} className="h-8 text-xs" />
            </div>
            <div className="grid grid-cols-2 gap-2">
              <div className="flex flex-col gap-1">
                <Label htmlFor="vip-org" className="text-xs">Organization</Label>
                <Input id="vip-org" placeholder="Studio / Lab" value={vipOrg} onChange={(e) => setVipOrg(e.target.value)} className="h-8 text-xs" />
              </div>
              <div className="flex flex-col gap-1">
                <Label htmlFor="vip-email" className="text-xs">Contact Email</Label>
                <Input id="vip-email" placeholder="maya@org.com" value={vipEmailInput} onChange={(e) => setVipEmailInput(e.target.value)} className="h-8 text-xs" />
              </div>
            </div>
            <div className="grid grid-cols-2 gap-2">
              <div className="flex flex-col gap-1">
                <Label htmlFor="vip-arch" className="text-xs">Archetype</Label>
                <Input id="vip-arch" value={vipArchetype} onChange={(e) => setVipArchetype(e.target.value)} className="h-8 text-xs" />
              </div>
              {editingVip ? (
                <div className="flex flex-col gap-1">
                  <Label className="text-xs">Status</Label>
                  <Select aria-label="VIP status" value={vipStatusInput} onValueChange={setVipStatusInput} className="h-8 text-xs">
                    {vipStatuses.map((st) => <SelectItem key={st} value={st}>{humanize(st)}</SelectItem>)}
                  </Select>
                </div>
              ) : (
                <div className="flex flex-col gap-1">
                  <Label htmlFor="vip-src" className="text-xs">Public Source</Label>
                  <Input id="vip-src" value={vipSource} onChange={(e) => setVipSource(e.target.value)} className="h-8 text-xs" />
                </div>
              )}
            </div>
            <div className="flex justify-end gap-2">
              <Button type="button" variant="outline" size="sm" onClick={() => setVipDialogOpen(false)}>Cancel</Button>
              <Button type="submit" variant="primary" size="sm" loading={busy === "save-vip"}>Save VIP</Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>

      <Dialog open={videoDialogOpen} onOpenChange={setVideoDialogOpen}>
        <DialogContent>
          <DialogTitle>{editingVideo ? `Edit Video: ${editingVideo.title}` : "Create Video Asset"}</DialogTitle>
          <form className="flex flex-col gap-2.5" onSubmit={(e) => void handleSaveVideo(e)}>
            <div className="flex flex-col gap-1">
              <Label htmlFor="vid-title" className="text-xs">Title</Label>
              <Input id="vid-title" value={vidTitle} onChange={(e) => setVidTitle(e.target.value)} className="h-8 text-xs" />
            </div>
            <div className="flex flex-col gap-1">
              <Label htmlFor="vid-hook" className="text-xs">3-Second Hook</Label>
              <Input id="vid-hook" value={vidHook} onChange={(e) => setVidHook(e.target.value)} className="h-8 text-xs" />
            </div>
            <div className="flex flex-col gap-1">
              <Label htmlFor="vid-script" className="text-xs">Script Dialogue</Label>
              <Textarea id="vid-script" value={vidScript} onChange={(e) => setVidScript(e.target.value)} />
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="w-40">
                <Select aria-label="Video platform" value={vidPlatform} onValueChange={setVidPlatform} className="h-8 text-xs">
                  <SelectItem value="tiktok">TikTok</SelectItem>
                  <SelectItem value="instagram_reels">Instagram Reels</SelectItem>
                  <SelectItem value="youtube_shorts">YouTube Shorts</SelectItem>
                </Select>
              </div>
              <div className="flex flex-wrap items-center gap-3">
                <Label className="text-xs">
                  <Checkbox checked={vidSponsored} onCheckedChange={(v) => setVidSponsored(v === true)} />
                  Sponsored
                </Label>
                <Label className="text-xs">
                  <Checkbox checked={vidFtc} onCheckedChange={(v) => setVidFtc(v === true)} />
                  FTC #Ad Disclosed
                </Label>
              </div>
            </div>
            <div className="flex justify-end gap-2">
              <Button type="button" variant="outline" size="sm" onClick={() => setVideoDialogOpen(false)}>Cancel</Button>
              <Button type="submit" variant="primary" size="sm" loading={busy === "save-video"}>Save Video</Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>

      <OutreachOperatorTools />

      <Dialog open={metricsVideo !== null} onOpenChange={(open) => !open && setMetricsVideo(null)}>
        <DialogContent>
          <DialogTitle>{metricsVideo ? `72h Retention Metrics: ${metricsVideo.title}` : "72h Metrics"}</DialogTitle>
          <form className="flex flex-col gap-3" onSubmit={(e) => void handleSaveVideoMetrics(e)}>
            <div className="grid grid-cols-3 gap-2">
              <div className="flex flex-col gap-1">
                <Label htmlFor="m-views" className="text-xs">Views</Label>
                <Input id="m-views" type="number" min="0" value={metricsViews} onChange={(e) => setMetricsViews(e.target.value)} className="h-8 text-xs" />
              </div>
              <div className="flex flex-col gap-1">
                <Label htmlFor="m-ret" className="text-xs">3s Retention %</Label>
                <Input id="m-ret" type="number" min="0" max="100" value={metricsRet3s} onChange={(e) => setMetricsRet3s(e.target.value)} className="h-8 text-xs" />
              </div>
              <div className="flex flex-col gap-1">
                <Label htmlFor="m-signups" className="text-xs">18+ Signups</Label>
                <Input id="m-signups" type="number" min="0" value={metricsSignups} onChange={(e) => setMetricsSignups(e.target.value)} className="h-8 text-xs" />
              </div>
            </div>
            <div className="flex justify-end gap-2">
              <Button type="button" variant="outline" size="sm" onClick={() => setMetricsVideo(null)}>Cancel</Button>
              <Button type="submit" variant="primary" size="sm" loading={busy === "save-metrics"}>Record Metrics</Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>

      <Dialog open={threadHumanId !== null} onOpenChange={(open) => !open && setThreadHumanId(null)}>
        <DialogContent>
          <DialogTitle>
            {`Conversation Thread: ${threadHuman?.displayLabel ?? threadMessages[0]?.gmailRecipient ?? threadHumanId ?? ""}`}
          </DialogTitle>
          <div className="flex max-h-96 flex-col gap-2 overflow-y-auto text-xs">
            {threadMessages.length === 0 ? (
              <p className="text-muted-foreground">No messages in this thread.</p>
            ) : (
              threadMessages.map((msg) => {
                const href = gmailThreadHref(msg.externalRef);
                return (
                  <div
                    key={msg.id}
                    className={`flex flex-col gap-1 rounded-md border border-border p-2.5 ${msg.direction === "inbound" ? "bg-muted/60" : "bg-card"}`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-semibold text-foreground">
                        {`${msg.direction === "inbound" ? "Inbound" : "Outbound"} · ${humanize(msg.channel)}`}
                      </span>
                      <StatusMark
                        tone={msg.status === "replied" || msg.status === "sent" || msg.status === "delivered" ? "ok" : msg.status.startsWith("blocked") || msg.status === "failed" || msg.status === "bounced" ? "destructive" : "neutral"}
                        label={gmailStatusLabels[msg.status] ?? humanize(msg.status)}
                        showLabel
                      />
                    </div>
                    {msg.subject ? <div className="font-medium text-foreground">{msg.subject}</div> : null}
                    <p className="whitespace-pre-wrap text-muted-foreground">{msg.bodySummary}</p>
                    <div className="flex flex-wrap items-center justify-between gap-2 text-muted-foreground">
                      <span>{formatShortTime(msg.sentAt ?? msg.createdAt)}</span>
                      {msg.externalRef ? (
                        href ? (
                          <a href={href} target="_blank" rel="noreferrer" className="font-mono text-primary underline">
                            {msg.externalRef}
                          </a>
                        ) : (
                          <span className="font-mono">{msg.externalRef}</span>
                        )
                      ) : null}
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}
