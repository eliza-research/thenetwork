import type {
  AdAdapterStatusItem,
  AdCampaignRecord,
  AdPlatform,
  AgentTickResult,
  AnalyticsOverviewPayload,
  AnomaliesApiPayload,
  AttributionApiPayload,
  AttributionModel,
  CompliancePayload,
  CoreCohortMatrix,
  DirectoryPayload,
  DiscoveredLeadRecordDto,
  EmulatorCitizenRecord,
  EmulatorCitizensPayload,
  EmulatorFaultRule,
  EmulatorManifestPayload,
  EmulatorRequestEntry,
  EmulatorStatusPayload,
  FunnelResult,
  GmailPollResult,
  GmailStatusPayload,
  HiringPacketDto,
  IntakeCandidateDto,
  MockTrafficEntry,
  OpsSummaryPayload,
  OutreachHeatmap,
  PlaybookHealthItem,
  SimStateApiPayload,
  SliceResult,
  SupplyDeficitsPayload,
  SupplyDemandCell,
  TimeSeriesApiPayload,
  TrajectoriesApiPayload,
  TrajectoryDetailPayload,
  VideoLintResult,
  WeeklyCityDropPayload,
} from "./types.ts";

export class ApiError extends Error {
  readonly status: number;
  readonly code?: string;
  readonly data: Record<string, unknown>;

  constructor(status: number, message: string, code?: string, data: Record<string, unknown> = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.data = data;
  }
}

export type AnalyticsQueryParams = {
  campaignId?: string;
  city?: string;
  appId?: string;
  desireLane?: string;
  channel?: string;
  fromMs?: number;
  toMs?: number;
};

function buildAnalyticsQs(params: AnalyticsQueryParams, extra: Record<string, string> = {}): string {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(extra)) {
    if (v) qs.set(k, v);
  }
  if (params.campaignId) qs.set("campaignId", params.campaignId);
  if (params.city && params.city !== "all") qs.set("city", params.city);
  if (params.appId && params.appId !== "all") qs.set("appId", params.appId);
  if (params.desireLane && params.desireLane !== "all") qs.set("desireLane", params.desireLane);
  if (params.channel && params.channel !== "all") qs.set("channel", params.channel);
  if (params.fromMs !== undefined && Number.isFinite(params.fromMs)) qs.set("fromMs", String(params.fromMs));
  if (params.toMs !== undefined && Number.isFinite(params.toMs)) qs.set("toMs", String(params.toMs));
  const str = qs.toString();
  return str ? `?${str}` : "";
}

function extractErrorMessage(rec: Record<string, unknown>, status: number): string {
  if (typeof rec.error === "string" && rec.error.trim()) return rec.error;
  if (typeof rec.payoutError === "string" && rec.payoutError.trim()) return rec.payoutError;
  if (typeof rec.rejectionReason === "string" && rec.rejectionReason.trim()) return rec.rejectionReason;
  if (typeof rec.blockedReason === "string" && rec.blockedReason.trim()) return rec.blockedReason;
  if (typeof rec.reason === "string" && rec.reason.trim()) return rec.reason;
  if (Array.isArray(rec.reasons) && rec.reasons.length > 0) {
    return rec.reasons.map(String).join("; ");
  }
  if (rec.screen && typeof rec.screen === "object" && !Array.isArray(rec.screen)) {
    const scr = rec.screen as Record<string, unknown>;
    if (Array.isArray(scr.reasons) && scr.reasons.length > 0) {
      return scr.reasons.map(String).join("; ");
    }
    if (typeof scr.decision === "string" && scr.decision.trim()) {
      return `Screening rejected: ${scr.decision}`;
    }
  }
  return `Request failed (${status})`;
}

export function createApiClient(getToken: () => string) {
  async function rawFetch(
    method: string,
    path: string,
    body?: unknown,
  ): Promise<{ res: Response; parsed: unknown; rec: Record<string, unknown> }> {
    const token = getToken();
    const headers: Record<string, string> = {};
    if (token) headers.Authorization = `Bearer ${token}`;
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const res = await fetch(path, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let parsed: unknown = {};
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = { raw: text };
      }
    }
    const rec = typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
    return { res, parsed, rec };
  }

  async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const { res, parsed, rec } = await rawFetch(method, path, body);
    if (!res.ok) {
      const msg = extractErrorMessage(rec, res.status);
      const code = typeof rec.code === "string" ? rec.code : undefined;
      throw new ApiError(res.status, msg, code, rec);
    }
    return parsed as T;
  }

  async function requestText(method: string, path: string, body?: unknown): Promise<string> {
    const token = getToken();
    const headers: Record<string, string> = {};
    if (token) headers.Authorization = `Bearer ${token}`;
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const res = await fetch(path, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    if (!res.ok) throw new ApiError(res.status, text || `Request failed (${res.status})`);
    return text;
  }

  async function requestOptional<T>(method: string, path: string, body?: unknown): Promise<T | null> {
    try {
      return await request<T>(method, path, body);
    } catch (err) {
      if (err instanceof ApiError && (err.status === 404 || err.status === 405)) {
        return null;
      }
      throw err;
    }
  }

  return {
    getOverview: (campaignId?: string) =>
      request<Record<string, unknown>>("GET", campaignId ? `/api/overview?campaignId=${encodeURIComponent(campaignId)}` : "/api/overview"),
    getCampaigns: () => request<{ campaigns: unknown[] }>("GET", "/api/campaigns?limit=100"),
    createCampaign: (payload: {
      slug: string;
      name: string;
      city: string;
      appId: string;
      riskDial?: string;
      monthlyBudgetCents?: number;
      dailyCapCents?: number;
      maxTaskCents?: number;
      status?: string;
    }) => request<{ campaign: unknown }>("POST", "/api/campaigns", payload),
    updateCampaign: (
      id: string,
      patch: {
        name?: string;
        city?: string;
        appId?: string;
        riskDial?: string;
        monthlyBudgetCents?: number;
        dailyCapCents?: number;
        maxTaskCents?: number;
        billingArmed?: boolean;
        status?: "draft" | "active" | "paused" | "completed";
      },
    ) => request<{ campaign: unknown }>("PATCH", `/api/campaigns/${encodeURIComponent(id)}`, patch),
    getOpsSummary: (campaignId?: string) =>
      request<OpsSummaryPayload>("GET", campaignId ? `/api/ops-summary?campaignId=${encodeURIComponent(campaignId)}` : "/api/ops-summary"),
    getCompliance: () => requestOptional<CompliancePayload>("GET", "/api/compliance"),
    getDirectory: (city?: string) =>
      request<DirectoryPayload>("GET", city && city !== "all" ? `/api/directory?city=${encodeURIComponent(city)}` : "/api/directory"),
    seedCity: (city: string) => request<Record<string, unknown>>("POST", `/api/seed/${encodeURIComponent(city)}`, {}),
    discoverCity: (city: string, opts?: { includeVipBd?: boolean; includeSources?: string[] }) =>
      request<{ leads?: unknown[]; persistedCount?: number; summary?: { totalLeads?: number; persistedCount?: number }; errors?: unknown[] }>(
        "POST",
        "/api/discovery",
        { city, ...(opts ?? {}) },
      ),
    convertDiscoveredLead: (payload: { lead: Record<string, unknown>; target: "bd" | "vip" | "human"; campaignId?: string }) =>
      request<Record<string, unknown>>("POST", "/api/discovery/convert", payload),

    getBanditArms: (campaignId?: string) =>
      request<{ arms: unknown[] }>("GET", campaignId ? `/api/bandit?campaignId=${encodeURIComponent(campaignId)}&limit=100` : "/api/bandit?limit=100"),
    createBanditArm: (payload: {
      campaignId: string;
      armKey: string;
      label: string;
      track: string;
      weight?: number;
      status?: "active" | "paused" | "killed";
    }) => request<{ arm: unknown }>("POST", "/api/bandit", payload),
    updateBanditArm: async (
      id: string,
      patch: { campaignId?: string; armKey?: string; label?: string; track?: string; status?: "active" | "paused" | "killed"; weight?: number },
    ) => {
      try {
        return await request<{ arm: unknown }>("PATCH", `/api/bandit/${encodeURIComponent(id)}`, patch);
      } catch (err) {
        if (err instanceof ApiError && (err.status === 404 || err.status === 405) && patch.armKey) {
          return request<{ arm: unknown }>("POST", "/api/bandit", { id, ...patch });
        }
        throw err;
      }
    },
    rebalanceBandit: (campaignId?: string) =>
      request<Record<string, unknown>>("POST", "/api/bandit/rebalance", campaignId ? { campaignId } : {}),
    setRiskDial: (campaignId: string, riskDial: string, billingArmed?: boolean) =>
      request<Record<string, unknown>>("POST", `/api/campaigns/${encodeURIComponent(campaignId)}/risk-dial`, {
        riskDial,
        ...(billingArmed !== undefined ? { billingArmed } : {}),
      }),
    toggleDaemon: (enabled: boolean) => request<Record<string, unknown>>("POST", "/api/autopilot/daemon", { enabled }),
    runDaemonTick: async (campaignId?: string) => {
      try {
        return await request<Record<string, unknown>>("POST", "/api/daemon/tick", campaignId ? { campaignId } : {});
      } catch (err) {
        if (err instanceof ApiError && (err.status === 404 || err.status === 405)) {
          return request<Record<string, unknown>>("POST", "/api/autopilot/tick", campaignId ? { campaignId } : {});
        }
        throw err;
      }
    },
    runAutopilotTick: (campaignId?: string) =>
      request<Record<string, unknown>>("POST", "/api/autopilot/tick", campaignId ? { campaignId } : {}),

    getAnalyticsFunnel: (params: AnalyticsQueryParams = {}) =>
      requestOptional<FunnelResult>("GET", `/api/analytics/funnel${buildAnalyticsQs(params)}`),
    getAnalyticsCohorts: (params: AnalyticsQueryParams = {}) =>
      requestOptional<CoreCohortMatrix>("GET", `/api/analytics/cohorts${buildAnalyticsQs(params)}`),
    getAnalyticsTimeSeries: (granularity = "day", params: AnalyticsQueryParams = {}) =>
      requestOptional<TimeSeriesApiPayload>("GET", `/api/analytics/timeseries${buildAnalyticsQs(params, { granularity })}`),
    getAnalyticsHeatmap: (params: AnalyticsQueryParams = {}) =>
      requestOptional<OutreachHeatmap>("GET", `/api/analytics/heatmap${buildAnalyticsQs(params)}`),
    getAnalyticsAttribution: (model: AttributionModel, params: AnalyticsQueryParams = {}) =>
      requestOptional<AttributionApiPayload>("GET", `/api/analytics/attribution${buildAnalyticsQs(params, { model })}`),
    getAnalyticsOverview: (params: AnalyticsQueryParams = {}) =>
      requestOptional<AnalyticsOverviewPayload>("GET", `/api/analytics/overview${buildAnalyticsQs(params)}`),
    getAnalyticsSupplyDemand: (params: AnalyticsQueryParams = {}) =>
      requestOptional<{ supplyDemandCells?: SupplyDemandCell[]; cells?: SupplyDemandCell[]; kFloor?: number }>(
        "GET",
        `/api/analytics/supply-demand${buildAnalyticsQs(params)}`,
      ),
    getAnalyticsAnomalies: (params: AnalyticsQueryParams = {}) =>
      requestOptional<AnomaliesApiPayload>("GET", `/api/analytics/anomalies${buildAnalyticsQs(params)}`),
    querySlice: (params: { metric: string; groupBy: string[]; granularity: string; filter?: AnalyticsQueryParams }) =>
      requestOptional<SliceResult>("POST", "/api/analytics/slice", { ...params, format: "json" }),
    exportSlice: (params: { metric: string; groupBy: string[]; granularity: string; format: "csv" | "json"; filter?: AnalyticsQueryParams }) =>
      requestText("POST", "/api/analytics/slice", params),
    exportEntity: (entity: string, format: "csv" | "json", campaignId?: string) => {
      const qs = new URLSearchParams({ format });
      if (campaignId) qs.set("campaignId", campaignId);
      return requestText("GET", `/api/export/${encodeURIComponent(entity)}?${qs.toString()}`);
    },

    getBdDeals: () => request<{ deals: unknown[] }>("GET", "/api/bd?limit=200"),
    createBdDeal: (payload: {
      campaignId: string;
      city?: string;
      venueName: string;
      vertical: string;
      contactEmail?: string | null;
      businessPhone?: string | null;
      offeredCents?: number;
      notes?: string | null;
    }) => request<{ deal: unknown }>("POST", "/api/bd", payload),
    updateBdDeal: (
      id: string,
      patch: {
        venueName?: string;
        contactEmail?: string | null;
        businessPhone?: string | null;
        offeredCents?: number;
        qrBatchId?: string | null;
        notes?: string | null;
      },
    ) => request<{ deal: unknown }>("PATCH", `/api/bd/${encodeURIComponent(id)}`, patch),
    advanceBdStage: (id: string, stage: string, notes?: string) =>
      request<Record<string, unknown>>("POST", `/api/bd/${encodeURIComponent(id)}/stage`, { stage, ...(notes ? { notes } : {}) }),
    startBdCallback: (id: string, businessPhone: string) =>
      request<{ challenge?: { challengeId?: string; expiresAt?: string }; expectedPin?: string }>(
        "POST",
        `/api/bd/${encodeURIComponent(id)}/callback`,
        { businessPhone },
      ),
    verifyBdCallbackPin: (id: string, pin: string) =>
      request<{ verified: boolean }>("POST", `/api/bd/${encodeURIComponent(id)}/callback`, { pin }),
    generateBdContract: (id: string, kind: string) =>
      request<{
        contract?: {
          contractHash?: string;
          text?: string;
          termsText?: string;
          title?: string;
          version?: string;
          kind?: string;
          [key: string]: unknown;
        };
        deal?: unknown;
      }>("POST", `/api/bd/${encodeURIComponent(id)}/contract`, { kind }),
    sendBdEmail: (
      id: string,
      payload: { recipientEmail?: string; subject?: string; body?: string; mode?: "draft" | "send" } = {},
    ) => request<Record<string, unknown>>("POST", `/api/bd/${encodeURIComponent(id)}/send`, payload),
    getQrBatches: () => request<{ batches: unknown[] }>("GET", "/api/qr-batches?limit=100"),
    createQrBatch: (payload: {
      campaignId: string;
      city: string;
      batchCode: string;
      destinationUrl: string;
      printQty: number;
      assignedToType?: "human" | "bd_deal" | null;
      assignedToId?: string | null;
    }) => request<Record<string, unknown>>("POST", "/api/qr-batches", payload),
    updateQrBatch: (
      id: string,
      patch: { assignedToType?: "human" | "bd_deal" | null; assignedToId?: string | null; destinationUrl?: string; printQty?: number },
    ) => request<{ batch: unknown }>("PATCH", `/api/qr-batches/${encodeURIComponent(id)}`, patch),

    getVips: () => request<{ prospects: unknown[]; archetypes?: unknown[] }>("GET", "/api/vips?limit=100"),
    createVip: (payload: {
      campaignId: string;
      city?: string;
      name: string;
      archetype: string;
      organization?: string | null;
      publicSource: string;
      sourceUrl?: string | null;
      contactEmail?: string | null;
      prestigeScore?: number;
    }) => request<{ prospect: unknown }>("POST", "/api/vips", payload),
    updateVip: (
      id: string,
      patch: {
        name?: string;
        contactEmail?: string | null;
        status?: string;
        prestigeScore?: number;
        inviteDraft?: string | null;
        organization?: string | null;
      },
    ) => request<{ prospect: unknown }>("PATCH", `/api/vips/${encodeURIComponent(id)}`, patch),
    draftVipInvite: (id: string, proofOfWork1Line: string, opts?: { offerMode?: "bilateral_intro" | "curated_table"; neighborhood?: string; dateLabel?: string }) =>
      request<Record<string, unknown>>("POST", `/api/vips/${encodeURIComponent(id)}/invite`, { proofOfWork1Line, ...(opts ?? {}) }),
    sendVipInvite: (
      id: string,
      payload: {
        recipientEmail?: string;
        subject?: string;
        body?: string;
        useGmailLocal?: boolean;
        mode?: "draft" | "send";
        isFollowup?: boolean;
        forceDryRun?: boolean;
      } = {},
    ) => request<Record<string, unknown>>("POST", `/api/vips/${encodeURIComponent(id)}/send`, payload),
    followUpVip: (id: string, payload: Record<string, unknown> = {}) =>
      request<Record<string, unknown>>("POST", `/api/vips/${encodeURIComponent(id)}/follow-up`, payload),

    getVideos: () => request<{ assets: unknown[] }>("GET", "/api/videos?limit=100"),
    createVideo: (payload: {
      campaignId: string;
      agentId?: string | null;
      title: string;
      hook: string;
      script: string;
      platform?: string | null;
      ftcDisclosed?: boolean;
      sponsored?: boolean;
    }) => request<{ asset: unknown }>("POST", "/api/videos", payload),
    updateVideo: (
      id: string,
      patch: {
        title?: string;
        hook?: string;
        script?: string;
        ftcDisclosed?: boolean;
        sponsored?: boolean;
        platform?: string | null;
        videoUrl?: string | null;
      },
    ) => request<{ asset: unknown }>("PATCH", `/api/videos/${encodeURIComponent(id)}`, patch),
    recordVideoMetrics: (id: string, payload: { views: number; retention3sPct: number; signups: number }) =>
      request<Record<string, unknown>>("POST", `/api/videos/${encodeURIComponent(id)}/metrics`, payload),
    lintVideo: async (payload: {
      id?: string;
      personaId?: string;
      appId?: string;
      title: string;
      hookText: string;
      dialogue: string;
      sponsored?: boolean;
      ftcDisclosureText?: string | null;
    }): Promise<{ lint: VideoLintResult }> => {
      const { res, rec } = await rawFetch("POST", "/api/videos/lint", payload);
      if (rec.lint && typeof rec.lint === "object") {
        return { lint: rec.lint as VideoLintResult };
      }
      if (!res.ok) {
        throw new ApiError(res.status, extractErrorMessage(rec, res.status), typeof rec.code === "string" ? rec.code : undefined, rec);
      }
      return { lint: { pass: true, errors: [], warnings: [] } };
    },
    advanceVideoStage: (id: string, stage: string, opts?: { qaApproved?: boolean } | true) => {
      const qaApproved = opts === true ? true : opts?.qaApproved;
      return request<Record<string, unknown>>("POST", `/api/videos/${encodeURIComponent(id)}/stage`, {
        stage,
        ...(qaApproved !== undefined ? { qaApproved } : {}),
      });
    },

    getGmailStatus: () => request<GmailStatusPayload>("GET", "/api/gmail/status"),
    checkGmailConnection: () => request<GmailStatusPayload>("POST", "/api/gmail/status/check", {}),
    openChromeSettings: () => request<{ ok: true }>("POST", "/api/gmail/setup/chrome", {}),
    openGmailAccount: () => request<{ ok: true }>("POST", "/api/gmail/setup/account", {}),
    createGmailDraft: (payload: {
      to: string;
      subject: string;
      bodyText: string;
      account?: string;
      campaignId?: string;
      humanId?: string;
      agentId?: string;
      expectedEmail?: boolean;
    }) => request<Record<string, unknown>>("POST", "/api/gmail/draft", payload),
    sendGmailLocal: (payload: {
      to: string;
      subject: string;
      bodyText: string;
      account?: string;
      campaignId?: string;
      humanId?: string;
      agentId?: string;
      expectedEmail?: boolean;
      forceDryRun?: boolean;
    }) => request<Record<string, unknown>>("POST", "/api/gmail/send", payload),
    pollGmailInbox: (payload: { account?: string; campaignId?: string; sinceDays?: number } = {}) =>
      request<GmailPollResult>("POST", "/api/gmail/poll", payload),
    resolveGmailTakeover: () =>
      request<{ ok: boolean; status?: GmailStatusPayload }>("POST", "/api/gmail/resolve-takeover", {}),

    getOutreach: () => request<{ messages: unknown[]; gmailDraftsEnabled?: boolean }>("GET", "/api/outreach?limit=200"),
    queueOutreach: (
      payload: {
        campaignId: string;
        agentId: string;
        humanId: string;
        tier: number;
        subject: string;
        bodyText: string;
      } & (
        | { channel: string; delivery?: "standard"; expectedEmail?: boolean; expectedRecipient?: string }
        | { channel: "email"; delivery: "gmail_review"; expectedEmail: true; expectedRecipient: string }
      ),
    ) => request<Record<string, unknown>>("POST", "/api/outreach", payload),
    openGmailDraft: (id: string) =>
      request<Record<string, unknown>>("POST", `/api/outreach/${encodeURIComponent(id)}/gmail-draft`, {}),
    sendGmailOutreach: (id: string) =>
      request<Record<string, unknown>>("POST", `/api/outreach/${encodeURIComponent(id)}/gmail-send`, {}),
    confirmGmailOutreach: async (id: string, outcome: "sent" | "discarded") => {
      try {
        return await request<Record<string, unknown>>("POST", `/api/outreach/${encodeURIComponent(id)}/gmail-confirm`, {
          outcome,
          confirmed: true,
        });
      } catch (err) {
        if (err instanceof ApiError && (err.status === 404 || err.status === 405)) {
          return request<Record<string, unknown>>("POST", `/api/outreach/${encodeURIComponent(id)}/gmail-draft/finish`, {
            outcome,
            confirmed: true,
          });
        }
        throw err;
      }
    },
    resetGmailDraft: (id: string) =>
      request<Record<string, unknown>>("POST", `/api/outreach/${encodeURIComponent(id)}/gmail-draft/reset`, { discarded: true }),
    finishGmailDraft: (id: string, outcome: "sent" | "discarded") =>
      request<Record<string, unknown>>("POST", `/api/outreach/${encodeURIComponent(id)}/gmail-draft/finish`, { outcome, confirmed: true }),
    dispatchOutreach: (campaignId?: string, opts?: { dryRun?: boolean }) =>
      request<{ sent?: number; dryRun?: number }>("POST", "/api/outreach/dispatch", {
        ...(campaignId ? { campaignId } : {}),
        ...(opts ?? {}),
      }),

    getTasks: () => request<{ tasks: unknown[] }>("GET", "/api/tasks?limit=200"),
    createTask: (payload: {
      campaignId: string;
      tier: number;
      taskKind: string;
      city?: string;
      title: string;
      briefText: string;
      vendorChannel: string;
      assigneeHumanId?: string | null;
      assigneeAgeYears?: number | null;
      amountCents?: number;
      qrBatchCode?: string | null;
      payoutRail?: string;
    }) => request<{ task: unknown }>("POST", "/api/tasks", payload),
    updateTask: (
      id: string,
      patch: {
        title?: string;
        status?: string;
        assigneeHumanId?: string | null;
        assigneeAgeYears?: number | null;
        amountCents?: number;
        payoutRail?: string;
        briefText?: string;
      },
    ) => request<{ task: unknown }>("PATCH", `/api/tasks/${encodeURIComponent(id)}`, patch),
    payTask: (id: string) =>
      request<Record<string, unknown>>("POST", `/api/tasks/${encodeURIComponent(id)}/pay`, {
        idempotencyKey: `task-pay:${id}`,
      }),
    buildHiringPacket: (payload: { role: string; city: string; budgetCents: number; neighborhood?: string; qrBatchCode?: string }) =>
      request<{ packet: HiringPacketDto }>("POST", "/api/hiring-packet", payload),

    getProofs: () => request<{ proofs: unknown[] }>("GET", "/api/proofs?limit=200"),
    submitProof: (payload: {
      taskId: string;
      proofKind: string;
      evidenceUrl?: string | null;
      qrScansCount?: number;
      verifiedSignupsCount?: number;
      ftcDisclosed: boolean;
      geoTimeValid: boolean;
      likenessReleaseOk?: boolean;
      shiftDone?: boolean;
      verifierNotes?: string | null;
      authorizePayout?: boolean;
      tripleFtc?: {
        nativeCommercialToggle: boolean;
        visualOverlayAdTag: boolean;
        spokenDisclosure: boolean;
        captionOrTranscript?: string | null;
      };
    }) => request<Record<string, unknown>>("POST", "/api/proofs", payload),
    reviewProof: async (
      id: string,
      verdict: "verified" | "rejected",
      verifierNotes?: string,
    ): Promise<{ approved?: boolean; proof?: unknown; reason?: string; reasons?: string[] }> => {
      const { res, rec } = await rawFetch("POST", `/api/proofs/${encodeURIComponent(id)}/review`, { verdict, verifierNotes });
      if (res.ok) return rec;
      if (res.status === 400 && (rec.proof || typeof rec.approved === "boolean")) {
        return rec;
      }
      throw new ApiError(res.status, extractErrorMessage(rec, res.status), typeof rec.code === "string" ? rec.code : undefined, rec);
    },

    getAntiFraud: () => request<{ claims: unknown[] }>("GET", "/api/antifraud?limit=200"),
    updateAntiFraudClaim: (id: string, patch: { status: string; reason?: string }) =>
      request<{ claim: unknown }>("PATCH", `/api/antifraud/${encodeURIComponent(id)}`, patch),
    scanSybilRings: (campaignId?: string) =>
      request<{ scan?: { clusters?: Array<{ clusterId: string; claimIds: string[]; reasons: string[] }> }; quarantinedClaimIds?: string[] }>(
        "POST",
        "/api/antifraud/scan-sybil",
        campaignId ? { campaignId } : {},
      ),
    getHumans: () => request<{ humans: unknown[] }>("GET", "/api/humans?limit=200"),
    createHuman: (payload: {
      handleOrEmailHmac?: string;
      displayLabel: string;
      channel: string;
      role: string;
      city?: string;
      contactEmail?: string | null;
      phoneE164?: string;
      lowestAge?: number | null;
      requireAdult?: boolean;
    }) => request<{ human: unknown }>("POST", "/api/humans", payload),
    stopHuman: (id: string, reason: string, phone?: string) =>
      request<{ human?: unknown; platformSuppression?: string }>("POST", `/api/humans/${encodeURIComponent(id)}/stop`, {
        reason,
        ...(phone ? { phone } : {}),
      }),
    banHuman: (id: string, reason: string) =>
      request<Record<string, unknown>>("POST", `/api/humans/${encodeURIComponent(id)}/ban`, { reason }),
    screenHuman: (id: string, payload: { replyText: string; statedAge?: number | null; taskId?: string }) =>
      request<Record<string, unknown>>("POST", `/api/humans/${encodeURIComponent(id)}/screen`, payload),

    getSuppressions: () => request<{ suppressions: unknown[] }>("GET", "/api/suppressions?limit=200"),
    addSuppression: (payload: { email?: string; phone?: string; contactHash?: string; reason: string; sourceChannel: string; isMinor: boolean }) =>
      request<{ ok?: boolean; suppression?: unknown; platformSuppression?: string }>("POST", "/api/suppressions", payload),
    deleteSuppression: (contactHash: string) =>
      request<Record<string, unknown>>("DELETE", `/api/suppressions/${encodeURIComponent(contactHash)}`),
    resetBreaker: (scope: string) =>
      request<Record<string, unknown>>("POST", `/api/compliance/breakers/${encodeURIComponent(scope)}/reset`, {}),

    getIntakeCandidates: () => requestOptional<{ candidates?: IntakeCandidateDto[] }>("GET", "/api/intake?limit=100"),
    scoreIntakeCandidate: (payload: {
      campaignId?: string;
      city: string;
      targetAppId: string;
      desireLane?: string;
      sourcePlatform: string;
      contactIdentifier: string;
      statedAge: number | null;
      replyOrBioText: string;
      persist?: boolean;
    }) => request<Record<string, unknown>>("POST", "/api/intake/score", payload),
    promoteIntakeCandidate: (id: string, payload: { channel?: string; valueDelivered?: boolean; explicitPositiveSignal?: boolean } = {}) =>
      request<Record<string, unknown>>("POST", `/api/intake/${encodeURIComponent(id)}/promote`, payload),
    getPlaybookHealth: () => requestOptional<{ ok?: boolean; platforms?: PlaybookHealthItem[] }>("GET", "/api/playbooks/health"),

    getAgents: () => request<{ agents: unknown[] }>("GET", "/api/agents?limit=50"),
    updateAgent: (id: string, patch: { provider?: string; dailyTurnCap?: number }) =>
      request<{ agent: unknown }>("PATCH", `/api/agents/${encodeURIComponent(id)}`, patch),
    tickAgent: async (id: string, payload: { campaignId?: string; prompt: string; dryRun?: boolean }): Promise<AgentTickResult> => {
      const { res, rec } = await rawFetch("POST", `/api/agents/${encodeURIComponent(id)}/tick`, payload);
      if (res.ok || (res.status === 403 && ("providerUsed" in rec || "blockedReason" in rec || "leakReasons" in rec))) {
        return rec as unknown as AgentTickResult;
      }
      throw new ApiError(res.status, extractErrorMessage(rec, res.status), typeof rec.code === "string" ? rec.code : undefined, rec);
    },
    pauseAgent: (id: string) => request<Record<string, unknown>>("POST", `/api/agents/${encodeURIComponent(id)}/pause`, {}),
    resumeAgent: (id: string) => request<Record<string, unknown>>("POST", `/api/agents/${encodeURIComponent(id)}/resume`, {}),
    switchAgentProvider: (id: string, provider: string, failoverProvider?: string | null) =>
      request<Record<string, unknown>>("POST", `/api/agents/${encodeURIComponent(id)}/provider`, {
        provider,
        ...(failoverProvider !== undefined ? { failoverProvider } : {}),
      }),

    getDevices: () => request<{ devices: unknown[] }>("GET", "/api/devices?limit=50"),
    createDevice: (payload: {
      label: string;
      platform: "macbook" | "android" | "ios";
      hostMachine?: string;
      serialOrUdid: string;
      assignedPersona?: string | null;
      simCarrier?: string | null;
    }) => request<{ device: unknown }>("POST", "/api/devices", payload),
    scanDevices: () => request<{ devices: unknown[]; diagnostics?: Record<string, unknown> }>("POST", "/api/devices/scan", {}),
    runDeviceAction: (id: string, payload: Record<string, unknown>) =>
      request<Record<string, unknown>>("POST", `/api/devices/${encodeURIComponent(id)}/action`, payload),
    resolveDeviceTakeover: (
      id: string,
      payload: { resolution?: "completed" | "dismissed"; note?: string } = { resolution: "completed" },
    ) =>
      request<{ ok?: boolean; device?: unknown }>("POST", `/api/devices/${encodeURIComponent(id)}/resolve-takeover`, payload),

    getAdsStatus: () =>
      requestOptional<{ liveBillingEnabled?: boolean; platforms?: AdAdapterStatusItem[] }>("GET", "/api/ads/status"),
    getAdCampaigns: () =>
      requestOptional<{ campaigns?: AdCampaignRecord[]; adapters?: AdAdapterStatusItem[] }>("GET", "/api/ads/campaigns"),
    createAdCampaign: (payload: {
      campaignId?: string;
      platform: AdPlatform;
      appId: string;
      city: string;
      name: string;
      dailyBudgetCents: number;
      destinationUrl: string;
      accountId?: string;
      objective?: string;
      adCopy?: string;
    }) =>
      request<{ ok: boolean; campaign?: AdCampaignRecord; result?: Record<string, unknown> }>(
        "POST",
        "/api/ads/campaigns",
        payload,
      ),
    pauseAdCampaign: (id: string) =>
      request<{ ok: boolean; campaign?: AdCampaignRecord }>("POST", `/api/ads/campaigns/${encodeURIComponent(id)}/pause`, {}),
    resumeAdCampaign: (id: string) =>
      request<{ ok: boolean; campaign?: AdCampaignRecord }>("POST", `/api/ads/campaigns/${encodeURIComponent(id)}/resume`, {}),
    sendAdConversion: (payload: Record<string, unknown>) =>
      request<Record<string, unknown>>("POST", "/api/ads/conversions", payload),

    getLlmTrajectories: () => request<{ trajectories: unknown[] }>("GET", "/api/llm/trajectories?limit=100"),
    getTrajectories: () => requestOptional<TrajectoriesApiPayload>("GET", "/api/trajectories?limit=50"),
    getTrajectoryDetail: (traceId: string) =>
      requestOptional<TrajectoryDetailPayload>("GET", `/api/trajectories/${encodeURIComponent(traceId)}?decrypt=1`),

    getSimState: async (): Promise<{ state: SimStateApiPayload | null; forbidden: boolean }> => {
      const { res, parsed } = await rawFetch("GET", "/api/sim/state");
      if (res.status === 403 || res.status === 404 || res.status === 405) {
        return { state: null, forbidden: res.status === 403 };
      }
      if (!res.ok) return { state: null, forbidden: false };
      return { state: parsed as SimStateApiPayload, forbidden: false };
    },
    sendSimCommand: async (command: Record<string, unknown>): Promise<{ ok: boolean; reason?: string; state?: SimStateApiPayload } | null> => {
      const { res, rec } = await rawFetch("POST", "/api/sim/command", command);
      if (res.status === 403 || res.status === 404 || res.status === 405) {
        return null;
      }
      if (res.ok || (res.status === 400 && typeof rec.ok === "boolean")) {
        return rec as { ok: boolean; reason?: string; state?: SimStateApiPayload };
      }
      throw new ApiError(res.status, extractErrorMessage(rec, res.status), typeof rec.code === "string" ? rec.code : undefined, rec);
    },
    runLaunchSim: (payload: { days?: number; seeds?: number[]; quick?: boolean; cities?: string[] }) =>
      request<{ ok: boolean; summary?: Record<string, unknown> }>("POST", "/api/simulate/launch", payload),
    getMockTraffic: () => requestOptional<{ entries?: MockTrafficEntry[] }>("GET", "/api/sim/mock/traffic?limit=60"),

    getEmulatorManifest: () =>
      requestOptional<EmulatorManifestPayload>("GET", "/api/emulators/manifest"),
    getEmulatorStatus: () =>
      requestOptional<EmulatorStatusPayload>("GET", "/api/emulators/status"),
    getEmulatorRequests: (params?: { service?: string; status?: number; limit?: number }) => {
      const qs = new URLSearchParams();
      if (params?.service) qs.set("service", params.service);
      if (params?.status !== undefined) qs.set("status", String(params.status));
      qs.set("limit", String(params?.limit ?? 80));
      return requestOptional<{ requests?: EmulatorRequestEntry[]; entries?: EmulatorRequestEntry[]; total?: number }>(
        "GET",
        `/api/emulators/requests?${qs.toString()}`,
      );
    },
    getEmulatorState: (service?: string) =>
      requestOptional<Record<string, unknown>>(
        "GET",
        service ? `/api/emulators/state?service=${encodeURIComponent(service)}` : "/api/emulators/state",
      ),
    listEmulatorFaults: () =>
      requestOptional<{ armed?: EmulatorFaultRule[]; faults?: EmulatorFaultRule[]; rules?: EmulatorFaultRule[] }>(
        "GET",
        "/api/emulators/fault",
      ),
    injectEmulatorFault: (rule: Record<string, unknown>) =>
      request<Record<string, unknown>>("POST", "/api/emulators/fault", rule),
    clearEmulatorFault: (id?: string) =>
      request<Record<string, unknown>>(
        "DELETE",
        id ? `/api/emulators/fault?id=${encodeURIComponent(id)}` : "/api/emulators/fault",
      ),
    resetEmulators: () => request<Record<string, unknown>>("POST", "/api/emulators/reset", {}),
    simulateWebhook: (payload: Record<string, unknown>) =>
      request<Record<string, unknown>>("POST", "/api/emulators/simulate/webhook", payload),
    simulateGmailInject: (payload: Record<string, unknown>) =>
      request<Record<string, unknown>>("POST", "/api/emulators/simulate/gmail-inject", payload),
    simulateTwilioDtmf: (payload: Record<string, unknown>) =>
      request<Record<string, unknown>>("POST", "/api/emulators/simulate/dtmf", payload),
    simulateSocialInbound: (payload: Record<string, unknown>) =>
      request<Record<string, unknown>>("POST", "/api/emulators/simulate/social-inbound", payload),
    simulateLlmScript: (payload: Record<string, unknown>) =>
      request<Record<string, unknown>>("POST", "/api/emulators/simulate/llm-script", payload),
    simulateDeviceTelemetry: (payload: Record<string, unknown>) =>
      request<Record<string, unknown>>("POST", "/api/emulators/simulate/device-telemetry", payload),
    simulateClock: (payload: { advanceMs?: number; setMs?: number; reset?: boolean }) =>
      request<Record<string, unknown>>("POST", "/api/emulators/simulate/clock", payload),
    getEmulatorCitizens: (params?: { city?: string; archetype?: string; converted?: string; q?: string; limit?: number }) => {
      const qs = new URLSearchParams();
      if (params?.city && params.city !== "all") qs.set("city", params.city);
      if (params?.archetype && params.archetype !== "all") qs.set("archetype", params.archetype);
      if (params?.converted) qs.set("converted", params.converted);
      if (params?.q) qs.set("q", params.q);
      if (params?.limit) qs.set("limit", String(params.limit));
      const query = qs.toString();
      return requestOptional<EmulatorCitizensPayload>(
        "GET",
        query ? `/api/emulators/citizens?${query}` : "/api/emulators/citizens",
      );
    },
    getEmulatorCitizen: (id: string) =>
      requestOptional<{ ok?: boolean; citizen?: EmulatorCitizenRecord }>(
        "GET",
        `/api/emulators/citizens/${encodeURIComponent(id)}`,
      ),
    tickEmulatorCitizens: (payload?: { advanceMs?: number; hours?: number; nowMs?: number }) =>
      request<{ ok?: boolean; executedCount?: number; executed?: unknown[]; nowMs?: number }>("POST", "/api/emulators/citizens/tick", payload ?? {}),
    triggerEmulatorCitizen: (
      id: string,
      payload: { action: string; text?: string; slug?: string; memberId?: string },
    ) =>
      request<{ ok?: boolean; citizen?: EmulatorCitizenRecord }>(
        "POST",
        `/api/emulators/citizens/${encodeURIComponent(id)}/trigger`,
        payload,
      ),

    runVipPipeline: (payload: { campaignId?: string; city?: string; limit?: number; dryRun?: boolean }) =>
      request<Record<string, unknown>>("POST", "/api/vips/pipeline/run", payload),
    apolloSearch: (payload: {
      city?: string;
      titles?: string[];
      query?: string;
      limit?: number;
      dryRun?: boolean;
    }) => request<Record<string, unknown>>("POST", "/api/apollo/search", payload),
    apolloEnrich: (payload: {
      name?: string;
      email?: string;
      linkedinUrl?: string;
      domain?: string;
      city?: string;
      dryRun?: boolean;
    }) => request<Record<string, unknown>>("POST", "/api/apollo/enrich", payload),
    apolloCredits: () => requestOptional<{ ok?: boolean; usage?: Record<string, unknown> }>("GET", "/api/apollo/credits"),

    playbooksDispatch: (payload: {
      platform: string;
      city?: string;
      contactIdentifier: string;
      identifierKind?: "handle" | "email" | "phone";
      interactionKind?: string;
      text?: string;
      campaignId?: string;
    }) => request<Record<string, unknown>>("POST", "/api/playbooks/dispatch", payload),
    playbooksLint: async (payload: {
      platform: string;
      text: string;
      isFirstTouch?: boolean;
      hasRecipientSpecificReference?: boolean;
      isBff?: boolean;
    }) => {
      const { res, rec } = await rawFetch("POST", "/api/playbooks/lint", payload);
      if (res.ok || (res.status === 400 && "risk" in rec)) {
        return rec;
      }
      throw new ApiError(res.status, extractErrorMessage(rec, res.status), typeof rec.code === "string" ? rec.code : undefined, rec);
    },
    playbooksInteract: (payload: {
      platform: string;
      contactIdentifier: string;
      interactionKind: string;
      direction?: "outbound" | "inbound";
      text?: string;
      campaignId?: string;
      outcome?: string;
    }) => request<Record<string, unknown>>("POST", "/api/playbooks/interact", payload),

    getBudgetLedger: (params?: { campaignId?: string; limit?: number }) => {
      const qs = new URLSearchParams();
      if (params?.campaignId) qs.set("campaignId", params.campaignId);
      qs.set("limit", String(params?.limit ?? 30));
      return requestOptional<{ entries?: Array<Record<string, unknown>> }>("GET", `/api/budget-ledger?${qs.toString()}`);
    },
    recordBudgetSpend: (payload: {
      campaignId: string;
      adapterId: string;
      tier?: number;
      amountCents: number;
      entryType?: "commit" | "reserve" | "release" | "refund";
      idempotencyKey: string;
    }) => request<Record<string, unknown>>("POST", "/api/budget-ledger/spend", payload),
    getVideosPacing: (campaignId?: string) =>
      requestOptional<{ ok?: boolean; pacing?: Record<string, unknown> }>(
        "GET",
        campaignId ? `/api/videos/pacing?campaignId=${encodeURIComponent(campaignId)}` : "/api/videos/pacing",
      ),
    printFliers: (payload: {
      campaignId?: string;
      quantity: number;
      productSpec: string;
      shipToName: string;
      shipToAddress: string;
      shipToCity: string;
      shipToState: string;
      shipToPostalCode: string;
      unitCostCents?: number;
    }) => request<Record<string, unknown>>("POST", "/api/print/fliers", payload),
    createLumaEvent: (payload: {
      campaignId?: string;
      title: string;
      description: string;
      city: string;
      startIso: string;
      endIso?: string;
    }) => request<Record<string, unknown>>("POST", "/api/events/luma", payload),
    getAdapters: () =>
      requestOptional<{ liveBillingEnabled?: boolean; adapters?: Array<Record<string, unknown>> }>("GET", "/api/adapters"),
    launchAdCampaign: (payload: {
      campaignId?: string;
      platform: AdPlatform;
      city: string;
      campaignName: string;
      objective: string;
      dailyBudgetCents: number;
      destinationUrl: string;
      adCopy: string;
      tier?: 3 | 4;
    }) => request<Record<string, unknown>>("POST", "/api/ads/launch", payload),

    getSupplyDeficits: (city?: string) =>
      requestOptional<SupplyDeficitsPayload>(
        "GET",
        city && city !== "all"
          ? `/api/bridge/supply-deficits?city=${encodeURIComponent(city)}`
          : "/api/bridge/supply-deficits",
      ),
    setHumanW9: (id: string, verified: boolean) =>
      request<{ ok: boolean; human?: unknown }>("POST", `/api/humans/${encodeURIComponent(id)}/w9`, {
        verified,
      }),
    syncBdVenue: (id: string) =>
      request<Record<string, unknown>>("POST", `/api/bd/${encodeURIComponent(id)}/sync-venue`, {}),
    postDogfoodPeonRole: (payload: {
      city: string;
      role: "venue_scout" | "event_host" | "flyer_captain" | "video_shooter";
      ownerId: string;
      neighborhood?: string;
      hourlyRateUsd?: number;
      shiftHours?: number;
    }) => request<Record<string, unknown>>("POST", "/api/dogfood/peon-role", payload),
    postDogfoodExchangeTask: (payload: {
      city: string;
      kind: "cohost_dinner" | "venue_scouting" | "table_setup";
      memberId: string;
      neighborhood?: string;
      dateLabel?: string;
    }) => request<Record<string, unknown>>("POST", "/api/dogfood/exchange-task", payload),
    postDogfoodLaunchEvent: (payload: {
      campaignId?: string;
      city: string;
      title: string;
      description: string;
      venueName?: string;
      startIso: string;
      capacity?: number;
    }) => request<Record<string, unknown>>("POST", "/api/dogfood/launch-event", payload),
    getDiscoveredLeads: (city?: string, limit = 30) => {
      const qs = new URLSearchParams({ limit: String(limit) });
      if (city && city !== "all") qs.set("city", city);
      return requestOptional<{ leads?: DiscoveredLeadRecordDto[] }>(
        "GET",
        `/api/discovery/leads?${qs.toString()}`,
      );
    },
    getWeeklyCityDrop: (city?: string) =>
      requestOptional<WeeklyCityDropPayload>(
        "GET",
        city && city !== "all"
          ? `/api/discovery/weekly-drop?city=${encodeURIComponent(city)}`
          : "/api/discovery/weekly-drop",
      ),
    createBringAFriendQrBatch: (payload: {
      campaignId: string;
      city: string;
      appId: "slop" | "friends";
      sequenceNumber?: number;
      neighborhood?: string;
    }) => request<Record<string, unknown>>("POST", "/api/qr-batches/bring-a-friend", payload),
    createAmbassadorPacket: (payload: {
      campaignId: string;
      city: string;
      appId: "friends" | "peon" | "ntwrk" | "slop";
      sequenceNumber?: number;
      ambassadorLabel?: string;
    }) => request<Record<string, unknown>>("POST", "/api/ambassadors/packet", payload),
  };
}

export type MarketingApi = ReturnType<typeof createApiClient>;
