import type { GmailLocalStatus } from "../src/adapters/gmail-draft.ts";
import type {
  AnomalyAlert,
  AttributionModel,
  AttributionRow,
  CohortMatrix as CoreCohortMatrix,
  FunnelResult,
  OutreachHeatmap,
  SafetyInvariantCounters,
  SliceResult,
  TimeSeriesPoint,
} from "@thenetwork/core";
import type {
  DecryptedTrajectorySpan,
  TrajectoryManifestRow,
  TrajectorySpan,
} from "@thenetwork/core";
import type {
  AntiFraudClaim,
  BanditArm,
  BdDeal,
  Campaign,
  CityAppDemandSignal,
  ContactSuppression,
  DailyLlmUsage,
  DeviceNode,
  DiscoveredLead,
  HumanPartner,
  LlmTrajectory,
  MarketingAgent,
  MarketingTask,
  OutreachMessage,
  ProofSubmission,
  QrBatch,
  VideoAsset,
  VipProspect,
} from "../src/types.ts";

export type {
  AnomalyAlert,
  AttributionModel,
  AttributionRow,
  CoreCohortMatrix,
  DecryptedTrajectorySpan,
  FunnelResult,
  OutreachHeatmap,
  SafetyInvariantCounters,
  SliceResult,
  TimeSeriesPoint,
  TrajectoryManifestRow,
  TrajectorySpan,
};

export type WorkspaceId = "command" | "analytics" | "outreach" | "trust" | "fleet";
export type BrandTheme = "network" | "love" | "career" | "friendship";
export type AdPlatform = "meta" | "google" | "tiktok" | "reddit" | "x";

export type AdCampaignRecord = {
  id: string;
  platform: string;
  appId: string;
  city: string;
  name: string;
  status: string;
  dailyBudgetCents: number;
  spentCents?: number;
  destinationUrl?: string;
  externalRef?: string | null;
  externalCampaignId?: string | null;
  mode?: string;
  metadata?: {
    adapterMode?: string;
    objective?: string;
    reason?: string;
    accountId?: string | null;
    lastAction?: string;
    lastAdapterMode?: string;
    lastReason?: string;
    [key: string]: unknown;
  };
  createdAt?: string;
  updatedAt?: string;
};

export type SupplyDemandCell = {
  city: string;
  lane: string;
  supply: number | null;
  demand: number | null;
  suppressed: boolean;
};

export type SupplyDeficitDto = {
  appId: string;
  city: string;
  domain: string;
  desireLane: string;
  activeAdultBucket: number;
  unmetAdultBucket: number;
  deficitRatioBps: number;
  topTags: string[];
  signalSource: string;
  urgencyScore: number;
};

export type SupplyDeficitsPayload = {
  ok: boolean;
  city: string | null;
  deficits: SupplyDeficitDto[];
  demandMultipliers: Record<string, number>;
  sourcingDemand?: Array<Record<string, unknown>>;
};

export type DiscoveredLeadRecordDto = {
  id?: string;
  city: string;
  dedupeKey: string;
  source: string;
  category: string;
  title: string;
  url?: string | null;
  desireLane?: string | null;
  vertical?: string | null;
  payload?: {
    score?: number;
    contactHint?: string | null;
    intentSignal?: {
      kind?: string;
      desireLane?: string;
      side?: string;
      suggestedOfferKind?: string;
      summaryPhrase?: string;
    } | null;
    [key: string]: unknown;
  };
};

export type WeeklyCityDropPayload = {
  ok?: boolean;
  digest?: {
    city: string;
    cityLabel: string;
    kAnonymityFloor: number;
    items: Array<{
      appId: string;
      desireLane: string;
      headline: string;
      anonymizedDemandBucket: number;
      topThemes: string[];
    }>;
    digestText: string;
  };
};

export type AnalyticsOverviewPayload = {
  supplyDemandCells?: SupplyDemandCell[];
  kFloor?: number;
};

export type BanditArmView = BanditArm & {
  cpaCents?: number | null;
  stopRate?: number;
  targetCpaCents?: number;
  ftcFailCount?: number;
};

export type AnalyticsFilterState = {
  city: string;
  appId: string;
  fromDate: string;
  toDate: string;
  granularity: "hour" | "day" | "week";
};

export type BudgetTrackItem = {
  id?: string;
  key?: string;
  track?: string;
  label?: string;
  name?: string;
  amountCents?: number;
  monthlyBudgetCents?: number;
  budgetCents?: number;
  allocationCents?: number;
  monthlyCents?: number;
  spentCents?: number;
  sharePct?: number;
};

export type ComplianceGateSummary = {
  mode?: string;
  status?: "GREEN" | "AMBER" | "RED";
  tier?: "GREEN" | "AMBER" | "RED";
  allowed?: boolean;
  reason?: string;
  reasons?: string[];
};

export type ComplianceAuditEntry = {
  id?: string;
  action?: string;
  actor?: string;
  targetType?: string | null;
  targetId?: string | null;
  createdAt?: string;
  at?: string;
  detail?: Record<string, unknown> | string | null;
};

export type CompliancePayload = {
  env?: string;
  liveBillingEnabled?: boolean;
  mockModeActive?: boolean;
  mockBaseUrl?: string | null;
  gates?: Record<string, ComplianceGateSummary>;
  breakers?: Record<string, { state?: string; reason?: string; trips?: number }>;
  aimd?: Record<string, { concurrency?: number; healthyStreak?: number; backoffUntilMs?: number }>;
  audit?: ComplianceAuditEntry[];
  auditRecent?: ComplianceAuditEntry[];
};

export type AdapterProviderStatus = {
  id: string;
  label?: string;
  configured: boolean;
  missingEnv?: string[];
  endpoint?: string;
};

export type PaidAdapterStatusItem = {
  id: string;
  label?: string;
  tier?: number;
  configured?: boolean;
  live?: boolean;
  liveBillingEnabled?: boolean;
  activeProvider?: string | null;
  readiness?: "ready" | "dry_run" | "missing_credentials" | (string & {});
  status?: string;
  mode?: string;
  providers?: AdapterProviderStatus[];
};

export type SocialAdapterStatusItem = {
  platform: string;
  configured: boolean;
  mockMode: boolean;
  url?: string;
};

export type AdAdapterStatusItem = {
  platform: string;
  configured?: boolean;
  mockMode?: boolean;
  liveBillingEnabled?: boolean;
  readiness?: string;
  campaignUrl?: string;
};

export type GmailStatusPayload = Pick<GmailLocalStatus,
  | "status"
  | "account"
  | "ok"
  | "configured"
  | "checkedAt"
  | "cdpConnected"
  | "cdpReachable"
  | "sendEnabled"
  | "driver"
  | "warmupDay"
  | "warmupStage"
  | "warmupUsedToday"
  | "warmupCapToday"
  | "remainingToday"
  | "allowlistMode"
  | "lastPollAt"
  | "needsTakeover"
  | "takeoverReason"
  | "setupHint"
  | "instructions"
> & {
  detectedAccounts?: readonly string[];
};

export type GmailActionReceipt = {
  at: string;
  action: "draft" | "send" | "vip_draft" | "vip_send" | "bd_draft" | "bd_send";
  ok: boolean;
  to: string;
  subject?: string;
  mode?: string;
  status?: string;
  externalRef?: string | null;
  threadId?: string | null;
  outreachId?: string | null;
  reason?: string | null;
};

export type OutreachComposePrefill = {
  to: string;
  subject: string;
  body?: string;
  mode?: "gmail_draft" | "gmail_send";
};

export type GmailPollResult = {
  ok?: boolean;
  status?: string;
  account?: string | null;
  checkedAt?: string;
  polled?: number;
  scanned?: number;
  replies?: number | unknown[];
  repliesCount?: number;
  bounces?: number | unknown[];
  bouncesCount?: number;
  stops?: number | unknown[];
  stopsCount?: number;
  minors?: number | unknown[];
  minorSignals?: number | unknown[];
  minorsCount?: number;
  messages?: Array<Record<string, unknown>>;
  events?: Array<Record<string, unknown>>;
  reason?: string;
};

export type OverviewPayload = {
  generatedAt?: string;
  emergencyLockdown?: boolean;
  campaigns?: {
    total?: number;
    active?: number;
    billingArmedCount?: number;
    lockdownCount?: number;
    slopCashEnabledCount?: number;
  };
  agents?: {
    total?: number;
    healthy?: number;
    paused?: number;
    rateLimited?: number;
    turnsUsedToday?: number;
    dailyTurnCapTotal?: number;
  };
  devices?: {
    total?: number;
    online?: number;
    leased?: number;
    needsTakeover?: number;
    actionsUsedToday?: number;
  };
  banditArms?: BanditArmView[];
  budget?: {
    monthlyBudgetCents?: number;
    spentCents?: number;
    reservedCents?: number;
    dailySpentCents?: number;
    dailyCapCents?: number;
    remainingMonthlyCents?: number;
  };
  attribution?: {
    siteVisits?: number;
    qrScans?: number;
    signupsStarted?: number;
    verifiedAdultSignups?: number;
    verifiedSignups?: number;
    signups?: number;
    videoViews?: number;
    blendedCpaCents?: number | null;
    cpaCents?: number | null;
    targetCpaCents?: number;
    cpaHistoryCents?: number[];
  };
  tasks?: {
    total?: number;
    open?: number;
    proofVerified?: number;
    paid?: number;
    disputed?: number;
  };
  proofs?: {
    total?: number;
    pending?: number;
    verified?: number;
    rejected?: number;
  };
  tracks?: BudgetTrackItem[];
  daemon?: {
    running: boolean;
    tickCount?: number;
    lastTickAt?: string | null;
    pausedQueues?: Record<string, string>;
  };
  adapters?: PaidAdapterStatusItem[];
  socialAdapters?: SocialAdapterStatusItem[];
  adAdapters?: AdAdapterStatusItem[];
  slopCash?: {
    enabled: boolean;
    reason?: string;
    mode?: string;
  };
  compliance?: CompliancePayload;
};

export type CityReadinessPayload = {
  code: string;
  label?: string;
  name?: string;
  stage: string;
  overrideStage?: string;
  platformActive?: boolean;
  budgetDefaults?: {
    targetCpaCents?: number;
    monthlyBudgetCents?: number;
  };
  readiness?: {
    currentStage?: string;
    nextStage?: string | null;
    canPromote?: boolean;
    readyForNext?: boolean;
    waitlistCount?: number;
    verifiedWaitlistAdults?: number;
    signedVenuesCount?: number;
    signedVenues?: number;
    activeAdults?: number;
    blockers?: string[];
  };
};

export type DesireLaneItem = {
  id: string;
  label: string;
  defaultAppId?: string;
  appId?: string;
  airGapGroup?: string;
  launchStatus?: string;
  status?: string;
};

export type DesireLaneMetric = {
  campaigns: number;
  tasks: number;
  banditArms: number;
  verifiedOutcomes: number;
  bdDeals: number;
  vipProspects: number;
  videos: number;
  demandCount?: number;
  supplyCount?: number;
};

export type DesireLanesPayload = {
  lanes: DesireLaneItem[];
  metrics: Record<string, DesireLaneMetric>;
};

export type LlmUsagePayload = {
  usage: DailyLlmUsage;
  caps: { dailyTokenCap: number; dailyCostCapMicros: number };
  deterministicSkips?: number;
  cacheStats?: {
    hits?: number;
    misses?: number;
    size?: number;
    deterministicSkips?: number;
  };
  budgetDecision?: { allowed: boolean; reason?: string };
};

export type CorePressurePayload = {
  mode: string;
  bridgeHealthy: boolean;
  bridgeFunctionsPresent?: boolean;
  paused: boolean;
  pausedQueues: string[];
  signals: CityAppDemandSignal[];
};

export type OpsSummaryPayload = {
  simEnabled?: boolean;
  gmailDraftsEnabled?: boolean;
  overview: OverviewPayload;
  cities: CityReadinessPayload[];
  desireLanes: DesireLanesPayload;
  llmUsage: LlmUsagePayload;
  corePressure: CorePressurePayload;
  compliance?: CompliancePayload;
};

export type TimeSeriesApiPayload = {
  granularity: string;
  series: {
    visits?: TimeSeriesPoint[];
    signups?: TimeSeriesPoint[];
    spendCents?: TimeSeriesPoint[];
    cpaCents?: TimeSeriesPoint[];
    meetings?: TimeSeriesPoint[];
    stops?: TimeSeriesPoint[];
  };
};

export type AttributionApiPayload = {
  model: AttributionModel;
  rows: AttributionRow[];
};

export type AnomaliesApiPayload = {
  alerts: AnomalyAlert[];
  safety: SafetyInvariantCounters;
};

export type TrajectoriesApiPayload = {
  traces: TrajectoryManifestRow[];
  hotTail: TrajectorySpan[];
  driver?: string;
};

export type TrajectoryDetailPayload = {
  traceId: string;
  manifest: TrajectoryManifestRow | null;
  spans: DecryptedTrajectorySpan[];
};

export type SimSnapshotDto = {
  playing?: boolean;
  running?: boolean;
  paused?: boolean;
  speedPreset?: "paused" | "1x" | "10x" | "60x" | "360x" | "1000x" | "turbo";
  speed?: "paused" | "1x" | "10x" | "60x" | "360x" | "1000x" | "turbo";
  responseMode?: "canned" | "hybrid" | "llm";
  effectiveResponseMode?: "canned" | "hybrid" | "llm";
  llmUnavailableReason?: string | null;
  simTimeMs?: number;
  simDay?: number;
  simHour?: number;
  simTimeLabel?: string;
  digest?: string;
  seed?: number;
  score?: number;
  safetyViolations?: number;
  llmBudget?: {
    spentUsd?: number;
    limitUsd?: number;
    spentMicros?: number;
    limitMicros?: number;
  };
  responseStats?: {
    mode?: "canned" | "hybrid" | "llm";
    effectiveMode?: "canned" | "hybrid" | "llm";
    costUsd?: number;
    spentUsd?: number;
    budgetLimitUsd?: number;
  };
  scorecard?: {
    simDay?: number;
    totalScore?: number;
    score?: number;
    safetyViolations?: number;
    canaryLeaks?: number;
    teenViolations?: number;
  };
  activeChaos?: Array<string | { id: string; enabled?: boolean }>;
};

export type SimStateApiPayload = {
  active?: boolean;
  scenarioId?: string;
  responseMode?: "canned" | "hybrid" | "llm";
  scenarios?: Array<{ id: string; title?: string; label?: string; name?: string }>;
  snapshot?: SimSnapshotDto;
  mockBaseUrl?: string;
  recentEvents?: Array<{ seq?: number; stage?: string; city?: string; platform?: string }>;
  recentAudit?: Array<{ ts?: number; action?: string; detail?: string }>;
};

export type MockTrafficEntry = {
  id?: string;
  seq?: number;
  ts?: number;
  timestamp?: string;
  service: string;
  method: string;
  path: string;
  status: number;
  latencyMs?: number;
  durationMs?: number;
  chaosFault?: string | null;
  fault?: string | null;
};

export type DirectoryPayload = {
  tracks?: BudgetTrackItem[];
  agencies?: Array<{ name: string; focus?: string; coreServices?: string; contactEmailOrIntake?: string }>;
  platforms?: Array<{ name: string; category?: string; bestRoleFit?: string; url?: string }>;
  printers?: Array<{ name: string; pickupLocation?: string; cost5k4x6PostcardsUsd?: string }>;
  corridors?: Array<{ neighborhood: string; landmarks?: string; bestWindows?: string }>;
};

export type VideoLintResult = {
  pass: boolean;
  errors: string[];
  warnings: string[];
};

export type AgentTickResult = {
  ok: boolean;
  providerUsed?: string;
  failedOverFrom?: string | null;
  model?: string;
  outputText?: string | null;
  tokensUsed?: number;
  inputTokens?: number;
  outputTokens?: number;
  costMicros?: number;
  costUsd?: number;
  latencyMs?: number;
  cached?: boolean;
  dryRun?: boolean;
  leakBlocked?: boolean;
  leakReasons?: string[];
  blockedReason?: string;
  reason?: string;
  actions?: Array<Record<string, unknown>>;
};

export type IntakeCandidateDto = {
  id: string;
  campaignId?: string | null;
  city: string;
  targetAppId: string;
  desireLane?: string | null;
  sourcePlatform: string;
  contactIdentifier?: string;
  contactHash?: string;
  statedAge?: number | null;
  qualityScore?: number;
  score?: number;
  status: string;
  isMinorSignal?: boolean;
  priorInviteCount?: number;
  reasons?: string[];
  createdAt?: string;
};

export type PlaybookHealthItem = {
  platform: string;
  status?: string;
  healthy?: boolean;
  totalInteractions?: number;
  sent?: number;
  replyRate?: number;
  stopRate?: number;
  reportRate?: number;
  breakerOpen?: boolean;
  warnings?: string[];
};

export type HiringPacketDto = {
  role?: string;
  city?: string;
  budgetCents?: number;
  craigslistTitle?: string;
  craigslistBody?: string;
  craigslistPost?: {
    category?: string;
    title?: string;
    body?: string;
    filterToken?: string;
    estimatedPostFeeCents?: number;
  };
  rentAHumanPayload?: Record<string, unknown>;
  agencyRfpEmail?: { subject?: string; body?: string; targetAgencies?: string[] };
  creatorBrief?: {
    subject?: string;
    body?: string;
    deliverables?: string[];
    ftcClause?: string;
    releaseClause?: string;
    nyll191dTerms?: string;
  };
  compliance?: {
    adultAgeFloor?: number;
    ftcDisclosureRequired?: boolean;
    nyCivilRightsReleaseRequired?: boolean;
    nyll191dClickwrapIncluded?: boolean;
    localLaborNote?: string;
    antiPostingNotice?: string;
    mtaExclusionNotice?: string;
  };
  [key: string]: unknown;
};

export type ToastItem = {
  id: number;
  tone: "info" | "ok" | "destructive";
  message: string;
};

export type EmulatorManifestEntry = {
  service?: string;
  name?: string;
  tier?: string;
  emulator?: string;
  status?: string;
  verified?: boolean;
  files?: string[];
  [key: string]: unknown;
};

export type EmulatorManifestPayload = {
  ok?: boolean;
  emulateActive: boolean;
  embedded: boolean;
  mockBaseUrl: string | null;
  manifest: {
    version?: string | number;
    entries?: EmulatorManifestEntry[];
    services?: Record<string, EmulatorManifestEntry> | EmulatorManifestEntry[];
    [key: string]: unknown;
  };
};

export type EmulatorFaultRule = {
  id?: string;
  service?: string;
  method?: string;
  path?: string;
  pathPattern?: string;
  status?: number;
  delayMs?: number;
  remaining?: number;
  probability?: number;
  fault?: {
    kind?: string;
    status?: number;
    delayMs?: number;
    body?: unknown;
    [key: string]: unknown;
  };
  enabled?: boolean;
  [key: string]: unknown;
};

export type EmulatorRequestEntry = {
  id?: string;
  seq?: number;
  atMs?: number;
  at?: string;
  service: string;
  method: string;
  path: string;
  status: number;
  latencyMs?: number;
  durationMs?: number;
  chaosApplied?: string | null;
  webhookFired?: boolean;
  [key: string]: unknown;
};

export type EmulatorStatusPayload = {
  ok?: boolean;
  emulateActive: boolean;
  embedded: boolean;
  mockBaseUrl: string | null;
  activeFaults: EmulatorFaultRule[];
  requestCount: number;
  webhooks: Array<{ id: string; service: string; url: string; active?: boolean }>;
};

export type EmulatorCitizenTimelineItem = {
  atMs?: number;
  ts?: number;
  surface?: string;
  kind?: string;
  action?: string;
  text?: string;
  detail?: unknown;
};

export type EmulatorCitizenRecord = {
  citizenId?: string;
  id?: string;
  name: string;
  city: string;
  age?: number;
  archetype: string;
  role?: string;
  company?: string;
  identities?: {
    email?: string;
    emailStatus?: string;
    phone?: string;
    phoneLineType?: string;
    linkedinHandle?: string;
    linkedinUrl?: string;
    xHandle?: string;
  };
  state?: {
    linkedinConnection?: string;
    touchesReceived?: number;
    repliesSent?: number;
    stopped?: boolean;
    bounced?: boolean;
    spamReported?: boolean;
    convertedMemberId?: string | null;
    lastTouchAt?: number | null;
    timeline?: EmulatorCitizenTimelineItem[];
  };
};

export type EmulatorCitizensPayload = {
  ok?: boolean;
  total?: number;
  citizens?: EmulatorCitizenRecord[];
  summary?: Record<string, unknown>;
};

export type WorkspaceDatasets = {
  campaigns: Campaign[];
  agents: MarketingAgent[];
  devices: DeviceNode[];
  banditArms: BanditArmView[];
  adCampaigns: AdCampaignRecord[];
  adAdapters: AdAdapterStatusItem[];
  supplyDemandCells: SupplyDemandCell[];
  deals: BdDeal[];
  qrBatches: QrBatch[];
  vips: VipProspect[];
  videos: VideoAsset[];
  outreach: OutreachMessage[];
  tasks: MarketingTask[];
  proofs: ProofSubmission[];
  claims: AntiFraudClaim[];
  humans: HumanPartner[];
  suppressions: ContactSuppression[];
  intakeCandidates: IntakeCandidateDto[];
  playbookHealth: PlaybookHealthItem[];
  llmTrajectories: LlmTrajectory[];
  trajectories: TrajectoryManifestRow[];
  hotTail: TrajectorySpan[];
  selectedTraceId: string | null;
  selectedTraceSpans: DecryptedTrajectorySpan[];
  mockTraffic: MockTrafficEntry[];
  discoveredLeads: DiscoveredLead[];
};
