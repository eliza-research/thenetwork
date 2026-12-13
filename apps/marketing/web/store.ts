import { useSyncExternalStore } from "react";
import { ApiError, createApiClient, type AnalyticsQueryParams, type MarketingApi } from "./api.ts";
import type {
  AgentTickResult,
  AnalyticsFilterState,
  AnomaliesApiPayload,
  AttributionApiPayload,
  AttributionModel,
  BrandTheme,
  CompliancePayload,
  CoreCohortMatrix,
  DirectoryPayload,
  EmulatorCitizenRecord,
  EmulatorFaultRule,
  EmulatorManifestPayload,
  EmulatorRequestEntry,
  EmulatorStatusPayload,
  FunnelResult,
  GmailActionReceipt,
  GmailPollResult,
  GmailStatusPayload,
  OpsSummaryPayload,
  OutreachComposePrefill,
  OutreachHeatmap,
  SimStateApiPayload,
  SliceResult,
  TimeSeriesApiPayload,
  ToastItem,
  WorkspaceDatasets,
  WorkspaceId,
} from "./types.ts";

const TOKEN_KEY = "thenetwork.marketing.token";
const FALLBACK_POLL_MS = 15_000;
const MAX_SSE_BACKOFF_MS = 30_000;

function readInitialToken(): string {
  if (typeof window === "undefined") return "";
  const hash = window.location.hash;
  const match = /(?:^#|&)token=([^&]+)/.exec(hash);
  if (match?.[1]) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(match[1]);
    } catch {
      return "";
    }
    try {
      window.sessionStorage.setItem(TOKEN_KEY, decoded);
      window.history.replaceState(null, "", window.location.pathname + window.location.search);
    } catch {
      return decoded;
    }
    return decoded;
  }
  try {
    return window.sessionStorage.getItem(TOKEN_KEY) ?? "";
  } catch {
    return "";
  }
}

export function buildAnalyticsParams(
  campaignId: string,
  filters: AnalyticsFilterState,
): AnalyticsQueryParams {
  const campaign = campaignId.trim();
  const city = filters.city.trim();
  const appId = filters.appId.trim();
  const fromDate = filters.fromDate.trim();
  const toDate = filters.toDate.trim();
  const fromMs = fromDate ? Date.parse(`${fromDate}T00:00:00.000Z`) : undefined;
  const toMs = toDate ? Date.parse(`${toDate}T23:59:59.999Z`) : undefined;
  return {
    campaignId: campaign || undefined,
    city: city && city !== "all" ? city : undefined,
    appId: appId && appId !== "all" ? appId : undefined,
    fromMs: fromMs !== undefined && Number.isFinite(fromMs) ? fromMs : undefined,
    toMs: toMs !== undefined && Number.isFinite(toMs) ? toMs : undefined,
  };
}

export interface MarketingStoreState {
  token: string;
  authStatus: "checking" | "authed" | "unauthorized" | "error";
  authMessage: string | null;
  workspace: WorkspaceId;
  brand: BrandTheme;
  selectedCity: string;
  selectedCampaignId: string;
  attributionModel: AttributionModel;
  analyticsFilters: AnalyticsFilterState;
  sseConnected: boolean;
  simEnabled: boolean;
  loading: boolean;
  workspaceLoading: boolean;
  gmailDraftsEnabled: boolean;
  gmailStatus: GmailStatusPayload | null;
  gmailCheck: "idle" | "detecting" | "verifying";
  gmailCheckError: string | null;
  lastGmailPoll: GmailPollResult | null;
  lastGmailReceipt: GmailActionReceipt | null;
  outreachPrefill: OutreachComposePrefill | null;
  outreachView: "bd" | "vip" | "video" | "inbox" | "ads";
  lastDeviceDiagnostics: Record<string, unknown> | null;
  summary: OpsSummaryPayload | null;
  compliance: CompliancePayload | null;
  directory: DirectoryPayload | null;
  funnel: FunnelResult | null;
  cohorts: CoreCohortMatrix | null;
  timeseries: TimeSeriesApiPayload | null;
  heatmap: OutreachHeatmap | null;
  attribution: AttributionApiPayload | null;
  anomalies: AnomaliesApiPayload | null;
  sliceResult: SliceResult | null;
  simState: SimStateApiPayload | null;
  emulatorManifest: EmulatorManifestPayload | null;
  emulatorStatus: EmulatorStatusPayload | null;
  emulatorRequests: EmulatorRequestEntry[];
  emulatorFaults: EmulatorFaultRule[];
  emulatorServiceFilter: string;
  emulatorCitizens: EmulatorCitizenRecord[];
  emulatorCitizensTotal: number;
  emulatorCitizenCityFilter: string;
  emulatorCitizenArchetypeFilter: string;
  lastLaunchSim: {
    digest?: string;
    seeds?: number[];
    pass?: boolean;
    blockingPassed?: number;
    blockingTotal?: number;
    summary?: Record<string, unknown>;
  } | null;
  lastAgentTick: Record<string, AgentTickResult>;
  datasets: WorkspaceDatasets;
  toasts: ToastItem[];
}

const emptyDatasets = (): WorkspaceDatasets => ({
  campaigns: [],
  agents: [],
  devices: [],
  banditArms: [],
  adCampaigns: [],
  adAdapters: [],
  supplyDemandCells: [],
  deals: [],
  qrBatches: [],
  vips: [],
  videos: [],
  outreach: [],
  tasks: [],
  proofs: [],
  claims: [],
  humans: [],
  suppressions: [],
  intakeCandidates: [],
  playbookHealth: [],
  llmTrajectories: [],
  trajectories: [],
  hotTail: [],
  selectedTraceId: null,
  selectedTraceSpans: [],
  mockTraffic: [],
  discoveredLeads: [],
});

class MarketingStore {
  private state: MarketingStoreState;
  private listeners = new Set<() => void>();
  private toastSeq = 0;
  private sseAbort: AbortController | null = null;
  private sseReconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private sseReconnectAttempt = 0;
  private pollInterval: ReturnType<typeof setInterval> | null = null;
  private refreshTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingSseEvents = new Set<string>();
  private gmailRequest = 0;
  readonly api: MarketingApi;

  constructor() {
    const token = readInitialToken();
    this.state = {
      token,
      authStatus: token ? "checking" : "unauthorized",
      authMessage: null,
      workspace: "command",
      brand: "network",
      selectedCity: "nyc",
      selectedCampaignId: "",
      attributionModel: "last_touch",
      analyticsFilters: {
        city: "all",
        appId: "all",
        fromDate: "",
        toDate: "",
        granularity: "day",
      },
      sseConnected: false,
      simEnabled: true,
      loading: false,
      workspaceLoading: false,
      gmailDraftsEnabled: false,
      gmailStatus: null,
      gmailCheck: "idle",
      gmailCheckError: null,
      lastGmailPoll: null,
      lastGmailReceipt: null,
      outreachPrefill: null,
      outreachView: "bd",
      lastDeviceDiagnostics: null,
      summary: null,
      compliance: null,
      directory: null,
      funnel: null,
      cohorts: null,
      timeseries: null,
      heatmap: null,
      attribution: null,
      anomalies: null,
      sliceResult: null,
      simState: null,
      emulatorManifest: null,
      emulatorStatus: null,
      emulatorRequests: [],
      emulatorFaults: [],
      emulatorServiceFilter: "all",
      emulatorCitizens: [],
      emulatorCitizensTotal: 0,
      emulatorCitizenCityFilter: "all",
      emulatorCitizenArchetypeFilter: "all",
      lastLaunchSim: null,
      lastAgentTick: {},
      datasets: emptyDatasets(),
      toasts: [],
    };
    this.api = createApiClient(() => this.state.token);
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getSnapshot = () => this.state;

  private update(patch: Partial<MarketingStoreState>) {
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) listener();
  }

  pushToast(tone: ToastItem["tone"], message: string) {
    const id = ++this.toastSeq;
    const next = [...this.state.toasts.slice(-1), { id, tone, message }];
    this.update({ toasts: next });
    setTimeout(() => {
      this.update({ toasts: this.state.toasts.filter((item) => item.id !== id) });
    }, tone === "destructive" ? 4500 : 3000);
  }

  dismissToast(id: number) {
    this.update({ toasts: this.state.toasts.filter((item) => item.id !== id) });
  }

  setToken(token: string) {
    const trimmed = token.trim();
    const prevToken = this.state.token;
    ++this.gmailRequest;
    try {
      if (trimmed) window.sessionStorage.setItem(TOKEN_KEY, trimmed);
      else window.sessionStorage.removeItem(TOKEN_KEY);
    } catch {
      this.state.token = trimmed;
    }
    this.update({
      token: trimmed,
      gmailStatus: null,
      gmailCheck: "idle",
      gmailCheckError: null,
      gmailDraftsEnabled: false,
      authStatus: trimmed ? "checking" : "unauthorized",
      authMessage: null,
      summary: trimmed ? this.state.summary : null,
    });
    if (!trimmed) {
      this.disconnectSse();
    } else if (trimmed === prevToken) {
      void this.loadAll();
      this.connectSse();
    }
  }

  setWorkspace(workspace: WorkspaceId) {
    this.update({ workspace });
    void this.loadWorkspaceData(workspace);
  }

  setBrand(brand: BrandTheme) {
    this.update({ brand });
    if (typeof document !== "undefined") {
      document.documentElement.setAttribute("data-brand", brand);
    }
  }

  setSelectedCity(city: string) {
    this.update({ selectedCity: city });
    void this.api.getDirectory(city).then((directory) => this.update({ directory })).catch(() => undefined);
  }

  setSelectedCampaign(campaignId: string) {
    const matched = this.state.datasets.campaigns.find((c) => c.id === campaignId);
    const nextCity = matched?.city ?? this.state.selectedCity;
    this.update({ selectedCampaignId: campaignId, selectedCity: nextCity });
    if (matched?.city && matched.city !== this.state.selectedCity) {
      void this.api.getDirectory(matched.city).then((directory) => this.update({ directory })).catch(() => undefined);
    }
    void Promise.all([this.loadCore(), this.loadWorkspaceData(this.state.workspace)]);
  }

  setOutreachView(outreachView: "bd" | "vip" | "video" | "inbox" | "ads") {
    this.update({ outreachView });
  }

  openLocalGmailWorkspace(prefill?: OutreachComposePrefill) {
    this.update({
      workspace: "outreach",
      outreachView: "inbox",
      ...(prefill ? { outreachPrefill: prefill } : {}),
    });
    void this.loadWorkspaceData("outreach");
  }

  clearOutreachPrefill() {
    this.update({ outreachPrefill: null });
  }

  setAnalyticsFilters(patch: Partial<AnalyticsFilterState>) {
    const next = { ...this.state.analyticsFilters, ...patch };
    this.update({ analyticsFilters: next });
    void this.loadWorkspaceData("analytics");
  }

  setAttributionModel(model: AttributionModel) {
    this.update({ attributionModel: model });
    const params = buildAnalyticsParams(this.state.selectedCampaignId, this.state.analyticsFilters);
    void this.api
      .getAnalyticsAttribution(model, params)
      .then((attribution) => {
        if (attribution) this.update({ attribution });
      })
      .catch((err: unknown) => {
        this.pushToast("destructive", err instanceof Error ? err.message : "Failed to load attribution");
      });
  }

  async loadAll() {
    if (!this.state.token) {
      this.update({ authStatus: "unauthorized" });
      return;
    }
    this.update({ loading: true });
    try {
      await this.loadCore();
      if (this.state.authStatus === "authed") {
        await this.loadWorkspaceData(this.state.workspace);
      }
    } finally {
      this.update({ loading: false });
    }
  }

  async loadCore() {
    const cid = this.state.selectedCampaignId || undefined;
    const skipFunnelInCore = this.state.workspace === "analytics";
    try {
      const [summary, campaignsRes, agentsRes, devicesRes, directory, funnel, anomalies, simRes, compliance] =
        await Promise.all([
          this.api.getOpsSummary(cid),
          this.api.getCampaigns().catch(() => ({ campaigns: [] })),
          this.api.getAgents().catch(() => ({ agents: [] })),
          this.api.getDevices().catch(() => ({ devices: [] })),
          this.api.getDirectory(this.state.selectedCity).catch(() => null),
          skipFunnelInCore
            ? Promise.resolve(null)
            : this.api.getAnalyticsFunnel({ campaignId: cid }).catch(() => null),
          this.api.getAnalyticsAnomalies({ campaignId: cid }).catch(() => null),
          this.api.getSimState().catch(() => ({ state: null, forbidden: false })),
          this.api.getCompliance().catch(() => null),
        ]);
      const campaigns = Array.isArray(campaignsRes.campaigns)
        ? (campaignsRes.campaigns as WorkspaceDatasets["campaigns"])
        : [];
      const agents = Array.isArray(agentsRes.agents)
        ? (agentsRes.agents as WorkspaceDatasets["agents"])
        : [];
      const devices = Array.isArray(devicesRes.devices)
        ? (devicesRes.devices as WorkspaceDatasets["devices"])
        : [];
      const nextCampaign =
        this.state.selectedCampaignId && campaigns.some((c) => c.id === this.state.selectedCampaignId)
          ? this.state.selectedCampaignId
          : campaigns[0]?.id || "";
      const simEnabled = summary.simEnabled !== undefined ? summary.simEnabled : !simRes.forbidden;
      const banditArms = Array.isArray(summary.overview.banditArms)
        ? summary.overview.banditArms
        : this.state.datasets.banditArms;
      this.update({
        authStatus: "authed",
        authMessage: null,
        summary,
        simEnabled,
        gmailDraftsEnabled: summary.gmailDraftsEnabled ?? this.state.gmailDraftsEnabled,
        directory: directory ?? this.state.directory,
        funnel: funnel ?? this.state.funnel,
        anomalies: anomalies ?? this.state.anomalies,
        simState: simRes.state ?? (simEnabled ? this.state.simState : null),
        compliance: compliance ?? summary.overview.compliance ?? summary.compliance ?? this.state.compliance,
        selectedCampaignId: nextCampaign,
        datasets: {
          ...this.state.datasets,
          campaigns,
          agents,
          devices,
          banditArms,
        },
      });
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        this.disconnectSse();
        this.update({ authStatus: "unauthorized", authMessage: "Invalid or expired bearer token." });
      } else {
        const msg = err instanceof Error ? err.message : "Failed to load Command Center.";
        this.update({ authStatus: this.state.summary ? "authed" : "error", authMessage: msg });
        this.pushToast("destructive", msg);
      }
    }
  }

  async loadWorkspaceData(workspace: WorkspaceId) {
    if (this.state.authStatus !== "authed" && !this.state.token) return;
    const cid = this.state.selectedCampaignId || undefined;
    this.update({ workspaceLoading: true });
    try {
      if (workspace === "analytics") {
        const params = buildAnalyticsParams(this.state.selectedCampaignId, this.state.analyticsFilters);
        const [timeseries, cohorts, heatmap, attribution, funnel, banditRes, supplyDemandRes, analyticsOverviewRes] = await Promise.all([
          this.api.getAnalyticsTimeSeries(this.state.analyticsFilters.granularity, params).catch(() => null),
          this.api.getAnalyticsCohorts(params).catch(() => null),
          this.api.getAnalyticsHeatmap(params).catch(() => null),
          this.api.getAnalyticsAttribution(this.state.attributionModel, params).catch(() => null),
          this.api.getAnalyticsFunnel(params).catch(() => null),
          this.api.getBanditArms(cid).catch(() => ({ arms: [] })),
          this.api.getAnalyticsSupplyDemand(params).catch(() => null),
          this.api.getAnalyticsOverview(params).catch(() => null),
        ]);
        const banditArms = Array.isArray(banditRes.arms) && banditRes.arms.length > 0
          ? (banditRes.arms as WorkspaceDatasets["banditArms"])
          : (this.state.summary?.overview.banditArms ?? this.state.datasets.banditArms);
        const supplyDemandCells =
          (Array.isArray(supplyDemandRes?.supplyDemandCells) && supplyDemandRes.supplyDemandCells) ||
          (Array.isArray(supplyDemandRes?.cells) && supplyDemandRes.cells) ||
          (Array.isArray(analyticsOverviewRes?.supplyDemandCells) && analyticsOverviewRes.supplyDemandCells) ||
          this.state.datasets.supplyDemandCells;
        this.update({
          timeseries: timeseries ?? this.state.timeseries,
          cohorts: cohorts ?? this.state.cohorts,
          heatmap: heatmap ?? this.state.heatmap,
          attribution: attribution ?? this.state.attribution,
          funnel: funnel ?? this.state.funnel,
          datasets: {
            ...this.state.datasets,
            banditArms,
            supplyDemandCells,
          },
        });
      } else if (workspace === "outreach") {
        const [dealsRes, qrRes, vipsRes, videosRes, outreachRes, humansRes, adsRes, adsStatusRes] = await Promise.all([
          this.api.getBdDeals().catch(() => ({ deals: [] })),
          this.api.getQrBatches().catch(() => ({ batches: [] })),
          this.api.getVips().catch(() => ({ prospects: [] })),
          this.api.getVideos().catch(() => ({ assets: [] })),
          this.api.getOutreach().catch(() => ({ messages: [], gmailDraftsEnabled: false })),
          this.api.getHumans().catch(() => ({ humans: [] })),
          this.api.getAdCampaigns().catch(() => null),
          this.api.getAdsStatus().catch(() => null),
        ]);
        const resolvedAdAdapters =
          (Array.isArray(adsStatusRes?.platforms) && adsStatusRes.platforms.length > 0 && adsStatusRes.platforms) ||
          (Array.isArray(adsRes?.adapters) && adsRes.adapters.length > 0 && adsRes.adapters) ||
          this.state.summary?.overview.adAdapters ||
          this.state.datasets.adAdapters;
        this.update({
          gmailDraftsEnabled: outreachRes.gmailDraftsEnabled === true,
          datasets: {
            ...this.state.datasets,
            deals: dealsRes.deals as WorkspaceDatasets["deals"],
            qrBatches: qrRes.batches as WorkspaceDatasets["qrBatches"],
            vips: vipsRes.prospects as WorkspaceDatasets["vips"],
            videos: videosRes.assets as WorkspaceDatasets["videos"],
            outreach: outreachRes.messages as WorkspaceDatasets["outreach"],
            humans: humansRes.humans as WorkspaceDatasets["humans"],
            adCampaigns: Array.isArray(adsRes?.campaigns) ? adsRes.campaigns : this.state.datasets.adCampaigns,
            adAdapters: resolvedAdAdapters,
          },
        });
      } else if (workspace === "trust") {
        const [tasksRes, proofsRes, afRes, humansRes, supRes, compliance, intakeRes, playbookRes] = await Promise.all([
          this.api.getTasks().catch(() => ({ tasks: [] })),
          this.api.getProofs().catch(() => ({ proofs: [] })),
          this.api.getAntiFraud().catch(() => ({ claims: [] })),
          this.api.getHumans().catch(() => ({ humans: [] })),
          this.api.getSuppressions().catch(() => ({ suppressions: [] })),
          this.api.getCompliance().catch(() => null),
          this.api.getIntakeCandidates().catch(() => null),
          this.api.getPlaybookHealth().catch(() => null),
        ]);
        this.update({
          compliance: compliance ?? this.state.compliance,
          datasets: {
            ...this.state.datasets,
            tasks: tasksRes.tasks as WorkspaceDatasets["tasks"],
            proofs: proofsRes.proofs as WorkspaceDatasets["proofs"],
            claims: afRes.claims as WorkspaceDatasets["claims"],
            humans: humansRes.humans as WorkspaceDatasets["humans"],
            suppressions: supRes.suppressions as WorkspaceDatasets["suppressions"],
            intakeCandidates: intakeRes?.candidates ?? this.state.datasets.intakeCandidates,
            playbookHealth: playbookRes?.platforms ?? this.state.datasets.playbookHealth,
          },
        });
      } else if (workspace === "fleet") {
        const [llmRes, trajRes, mockRes] = await Promise.all([
          this.api.getLlmTrajectories().catch(() => ({ trajectories: [] })),
          this.api.getTrajectories().catch(() => null),
          this.api.getMockTraffic().catch(() => null),
          this.loadEmulators(),
        ]);
        const traces = trajRes?.traces ?? [];
        const hasCurrent = traces.some((t) => t.traceId === this.state.datasets.selectedTraceId);
        const selectedTraceId = hasCurrent ? this.state.datasets.selectedTraceId : (traces[0]?.traceId ?? null);
        let selectedTraceSpans = hasCurrent ? this.state.datasets.selectedTraceSpans : [];
        if (selectedTraceId) {
          const detail = await this.api.getTrajectoryDetail(selectedTraceId).catch(() => null);
          if (detail) selectedTraceSpans = detail.spans;
        }
        this.update({
          datasets: {
            ...this.state.datasets,
            llmTrajectories: llmRes.trajectories as WorkspaceDatasets["llmTrajectories"],
            trajectories: traces,
            hotTail: trajRes?.hotTail ?? [],
            selectedTraceId,
            selectedTraceSpans,
            mockTraffic: mockRes?.entries ?? [],
          },
        });
      }
    } catch (err) {
      if (err instanceof Error) this.pushToast("destructive", err.message);
    } finally {
      this.update({ workspaceLoading: false });
    }
  }

  async selectTrace(traceId: string) {
    this.update({ datasets: { ...this.state.datasets, selectedTraceId: traceId } });
    const detail = await this.api.getTrajectoryDetail(traceId).catch(() => null);
    if (detail) {
      this.update({ datasets: { ...this.state.datasets, selectedTraceId: traceId, selectedTraceSpans: detail.spans } });
    }
  }

  async runSlice(params: { metric: string; groupBy: string[]; granularity: string }) {
    const filter = buildAnalyticsParams(this.state.selectedCampaignId, this.state.analyticsFilters);
    const result = await this.api.querySlice({ ...params, filter }).catch((err: unknown) => {
      this.pushToast("destructive", err instanceof Error ? err.message : "Slice query failed");
      return null;
    });
    if (result) {
      this.update({ sliceResult: result });
    }
  }

  async sendSimCommand(command: Record<string, unknown>, toastLabel?: string) {
    try {
      const res = await this.api.sendSimCommand(command);
      if (res === null) {
        this.update({ simEnabled: false });
        this.pushToast("destructive", "Simulation routes are disabled in this environment.");
        return;
      }
      if (res.state) {
        this.update({ simState: res.state });
      } else {
        const fresh = await this.api.getSimState().catch(() => ({ state: null, forbidden: false }));
        if (fresh.state) this.update({ simState: fresh.state });
      }
      if (res.ok === false) {
        this.pushToast("destructive", res.reason ?? "Simulation command rejected");
      } else if (toastLabel) {
        this.pushToast("ok", toastLabel);
      }
      this.scheduleRefresh();
    } catch (err) {
      this.pushToast("destructive", err instanceof Error ? err.message : "Simulation command failed");
    }
  }

  async runLaunchSim(city: string) {
    try {
      const res = await this.api.runLaunchSim({ days: 14, seeds: [11], quick: true, cities: [city] });
      const summary = res.summary ?? {};
      const seedVal = typeof summary.seed === "number" ? summary.seed : undefined;
      const seeds = Array.isArray(summary.seeds)
        ? (summary.seeds as number[])
        : seedVal !== undefined
          ? [seedVal]
          : [11];
      const pass =
        typeof summary.allBlockingPass === "boolean"
          ? summary.allBlockingPass
          : typeof summary.passed === "boolean"
            ? summary.passed
            : false;
      const blockingPassed = typeof summary.blockingPassed === "number" ? summary.blockingPassed : undefined;
      const blockingTotal = typeof summary.blockingTotal === "number" ? summary.blockingTotal : undefined;
      this.update({
        lastLaunchSim: {
          digest: typeof summary.digest === "string" ? summary.digest : undefined,
          seeds,
          pass,
          blockingPassed,
          blockingTotal,
          summary,
        },
      });
      this.pushToast(
        pass ? "ok" : "destructive",
        pass
          ? `Simulated ${city.toUpperCase()} launch (${blockingPassed ?? "all"}/${blockingTotal ?? "all"} gates passed)`
          : `Sim ${city.toUpperCase()} failed (${blockingPassed ?? 0}/${blockingTotal ?? 0} blocking gates)`,
      );
    } catch (err) {
      this.pushToast("destructive", err instanceof Error ? err.message : "Simulation run failed");
    }
  }

  recordAgentTick(agentId: string, result: AgentTickResult) {
    this.update({
      lastAgentTick: { ...this.state.lastAgentTick, [agentId]: result },
    });
  }

  recordDiscoveredLeads(leads: WorkspaceDatasets["discoveredLeads"]) {
    this.update({
      datasets: { ...this.state.datasets, discoveredLeads: leads },
    });
  }

  recordDeviceDiagnostics(diagnostics: Record<string, unknown> | null) {
    this.update({ lastDeviceDiagnostics: diagnostics });
  }

  recordGmailPoll(result: GmailPollResult) {
    this.update({ lastGmailPoll: result });
  }

  nowIso(explicit?: string | number | null): string {
    if (typeof explicit === "string" && explicit.trim()) return explicit;
    if (typeof explicit === "number" && Number.isFinite(explicit)) return new Date(explicit).toISOString();
    const summaryClock = this.state.summary?.overview?.generatedAt;
    if (typeof summaryClock === "string" && summaryClock.trim()) return summaryClock;
    return new Date(Date.now()).toISOString();
  }

  recordGmailReceipt(receipt: GmailActionReceipt) {
    this.update({ lastGmailReceipt: receipt });
  }

  async refreshGmailConnection(verify = false) {
    if (this.state.authStatus !== "authed" || this.state.gmailCheck === "verifying") return;
    if (!verify && this.state.gmailCheck === "detecting") return;
    const request = ++this.gmailRequest;
    const nextCheck = verify ? "verifying" : this.state.gmailStatus ? "idle" : "detecting";
    this.update({ gmailCheck: nextCheck, gmailCheckError: null });
    try {
      const gmailStatus = verify ? await this.api.checkGmailConnection() : await this.api.getGmailStatus();
      if (request === this.gmailRequest) this.update({ gmailStatus, gmailCheck: "idle" });
    } catch (err) {
      if (request === this.gmailRequest) this.update({
        gmailStatus: null,
        gmailCheck: "idle",
        gmailCheckError: err instanceof Error ? err.message : "Could not check the local Chrome connection.",
      });
    }
  }

  setEmulatorServiceFilter(service: string) {
    const normalized = service.trim() || "all";
    this.update({ emulatorServiceFilter: normalized });
    void this.loadEmulators(normalized === "all" ? "" : normalized);
  }

  setEmulatorCitizenFilters(filters: { city?: string; archetype?: string }) {
    const nextCity = filters.city ?? this.state.emulatorCitizenCityFilter;
    const nextArchetype = filters.archetype ?? this.state.emulatorCitizenArchetypeFilter;
    this.update({
      emulatorCitizenCityFilter: nextCity,
      emulatorCitizenArchetypeFilter: nextArchetype,
    });
    void this.loadEmulatorCitizens(nextCity, nextArchetype);
  }

  async loadEmulatorCitizens(cityFilter?: string, archetypeFilter?: string) {
    if (!this.state.token) return;
    const city = cityFilter ?? this.state.emulatorCitizenCityFilter;
    const archetype = archetypeFilter ?? this.state.emulatorCitizenArchetypeFilter;
    const res = await this.api
      .getEmulatorCitizens({
        city: city !== "all" ? city : undefined,
        archetype: archetype !== "all" ? archetype : undefined,
        limit: 80,
      })
      .catch(() => null);
    if (!res) return;
    const list = Array.isArray(res.citizens) ? res.citizens : [];
    this.update({
      emulatorCitizens: list,
      emulatorCitizensTotal: typeof res.total === "number" ? res.total : list.length,
    });
  }

  async loadEmulators(serviceFilter?: string) {
    if (!this.state.token) return;
    const activeFilter =
      serviceFilter !== undefined
        ? serviceFilter.trim()
        : this.state.emulatorServiceFilter === "all"
          ? ""
          : this.state.emulatorServiceFilter;
    const [manifest, status, reqs, faults, citizensRes] = await Promise.all([
      this.api.getEmulatorManifest().catch(() => null),
      this.api.getEmulatorStatus().catch(() => null),
      this.api.getEmulatorRequests({ service: activeFilter || undefined, limit: 80 }).catch(() => null),
      this.api.listEmulatorFaults().catch(() => null),
      this.api
        .getEmulatorCitizens({
          city: this.state.emulatorCitizenCityFilter !== "all" ? this.state.emulatorCitizenCityFilter : undefined,
          archetype: this.state.emulatorCitizenArchetypeFilter !== "all" ? this.state.emulatorCitizenArchetypeFilter : undefined,
          limit: 80,
        })
        .catch(() => null),
    ]);
    const requestList = Array.isArray(reqs?.requests)
      ? reqs.requests
      : Array.isArray(reqs?.entries)
        ? reqs.entries
        : this.state.emulatorRequests;
    const faultList = Array.isArray(faults?.armed)
      ? faults.armed
      : Array.isArray(faults?.faults)
        ? faults.faults
        : Array.isArray(faults?.rules)
          ? faults.rules
          : Array.isArray(status?.activeFaults)
            ? status.activeFaults
            : this.state.emulatorFaults;
    const citizenList = Array.isArray(citizensRes?.citizens) ? citizensRes.citizens : this.state.emulatorCitizens;
    const citizenTotal =
      typeof citizensRes?.total === "number"
        ? citizensRes.total
        : citizensRes
          ? citizenList.length
          : this.state.emulatorCitizensTotal;
    this.update({
      emulatorManifest: manifest ?? this.state.emulatorManifest,
      emulatorStatus: status ?? this.state.emulatorStatus,
      emulatorRequests: requestList,
      emulatorFaults: faultList,
      emulatorCitizens: citizenList,
      emulatorCitizensTotal: citizenTotal,
    });
  }

  private scheduleRefresh(eventTypes?: readonly string[]) {
    if (eventTypes && eventTypes.length > 0) {
      for (const t of eventTypes) this.pendingSseEvents.add(t);
    } else {
      this.pendingSseEvents.add("*");
    }
    if (this.refreshTimer) return;
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = null;
      const events = new Set(this.pendingSseEvents);
      this.pendingSseEvents.clear();
      const ws = this.state.workspace;
      const wildcard = events.has("*") || events.size === 0;
      const needsCore =
        wildcard ||
        events.has("overview") ||
        events.has("campaign") ||
        events.has("agent") ||
        events.has("device") ||
        events.has("daemon") ||
        events.has("compliance") ||
        events.has("bandit") ||
        events.has("sim");
      const needsWorkspace =
        wildcard ||
        (ws === "analytics" && (events.has("analytics") || events.has("attribution") || events.has("bandit") || events.has("overview"))) ||
        (ws === "outreach" && (events.has("outreach") || events.has("bd_deal") || events.has("vip_prospect") || events.has("video_asset") || events.has("qr_batch") || events.has("campaign"))) ||
        (ws === "trust" && (events.has("task") || events.has("proof") || events.has("antifraud") || events.has("compliance") || events.has("human"))) ||
        (ws === "fleet" && (events.has("agent") || events.has("device") || events.has("compliance") || events.has("sim") || events.has("outreach") || events.has("overview")));
      if (events.size === 1 && events.has("sim")) {
        void this.api.getSimState().then((simRes) => {
          if (simRes.state) this.update({ simState: simRes.state });
        }).catch(() => undefined);
        if (ws === "fleet") {
          void this.loadEmulators();
        }
        return;
      }
      if (needsCore) {
        void this.loadCore();
      }
      if (needsWorkspace) {
        void this.loadWorkspaceData(ws);
      }
    }, 350);
  }

  private startFallbackPolling() {
    if (this.pollInterval || !this.state.token) return;
    this.pollInterval = setInterval(() => {
      if (!this.state.token || this.state.sseConnected) return;
      void this.loadCore();
      void this.loadWorkspaceData(this.state.workspace);
    }, FALLBACK_POLL_MS);
  }

  private stopFallbackPolling() {
    if (this.pollInterval) {
      clearInterval(this.pollInterval);
      this.pollInterval = null;
    }
  }

  private scheduleSseReconnect() {
    if (this.sseReconnectTimer || !this.state.token) return;
    const delay = Math.min(MAX_SSE_BACKOFF_MS, 2_000 * 2 ** Math.min(4, this.sseReconnectAttempt));
    this.sseReconnectAttempt += 1;
    this.sseReconnectTimer = setTimeout(() => {
      this.sseReconnectTimer = null;
      if (this.state.token) {
        this.connectSse();
      }
    }, delay);
  }

  connectSse() {
    if (this.sseAbort) {
      this.sseAbort.abort();
      this.sseAbort = null;
    }
    if (this.sseReconnectTimer) {
      clearTimeout(this.sseReconnectTimer);
      this.sseReconnectTimer = null;
    }
    if (!this.state.token) return;
    const controller = new AbortController();
    this.sseAbort = controller;
    const token = this.state.token;

    const run = async () => {
      try {
        const res = await fetch("/api/events", {
          headers: { Authorization: `Bearer ${token}`, Accept: "text/event-stream" },
          signal: controller.signal,
        });
        if (!res.ok || !res.body) {
          this.update({ sseConnected: false });
          this.startFallbackPolling();
          if (res.status !== 401) this.scheduleSseReconnect();
          return;
        }
        this.sseReconnectAttempt = 0;
        this.stopFallbackPolling();
        this.update({ sseConnected: true });
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        while (!controller.signal.aborted) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const frames = buffer.split("\n\n");
          buffer = frames.pop() ?? "";
          const eventTypes: string[] = [];
          for (const frame of frames) {
            const dataLines = frame
              .split("\n")
              .filter((line) => line.startsWith("data:"))
              .map((line) => line.slice(5).trim());
            if (dataLines.length === 0) continue;
            try {
              const parsed = JSON.parse(dataLines.join("\n")) as { type?: unknown };
              if (typeof parsed.type === "string" && parsed.type.trim()) {
                eventTypes.push(parsed.type.trim());
              } else {
                eventTypes.push("*");
              }
            } catch {
              eventTypes.push("*");
            }
          }
          if (eventTypes.length > 0) {
            this.scheduleRefresh(eventTypes);
            if (
              this.state.gmailStatus !== null &&
              eventTypes.some((t) => t === "outreach" || t === "compliance" || t === "*")
            ) {
              void this.refreshGmailConnection(false);
            }
          }
        }
      } catch {
        if (!controller.signal.aborted) {
          this.update({ sseConnected: false });
        }
      } finally {
        if (this.sseAbort === controller) {
          this.update({ sseConnected: false });
          if (!controller.signal.aborted && this.state.token) {
            this.startFallbackPolling();
            this.scheduleSseReconnect();
          }
        }
      }
    };

    void run();
  }

  disconnectSse() {
    if (this.sseAbort) {
      this.sseAbort.abort();
      this.sseAbort = null;
    }
    if (this.sseReconnectTimer) {
      clearTimeout(this.sseReconnectTimer);
      this.sseReconnectTimer = null;
    }
    this.stopFallbackPolling();
    if (this.refreshTimer) {
      clearTimeout(this.refreshTimer);
      this.refreshTimer = null;
    }
    this.sseReconnectAttempt = 0;
    this.update({ sseConnected: false });
  }
}

export const marketingStore = new MarketingStore();

export function useMarketingStore(): MarketingStoreState {
  return useSyncExternalStore(marketingStore.subscribe, marketingStore.getSnapshot, marketingStore.getSnapshot);
}
