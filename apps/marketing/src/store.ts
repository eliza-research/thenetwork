// Persistent and in-memory stores for @thenetwork/marketing (Node 26).
// Delegates every policy and device safety decision to canonical ./policy.ts & ./constants.ts,
// wraps every critical state transition in Postgres sql.begin(...) + SELECT ... FOR UPDATE,
// and implements full Memory + Pg CRUD across all 17 marketing.* tables.

import { createHmac, randomUUID } from "node:crypto";
import { DAY, RealClock } from "../../../packages/core/src/clock.ts";
import { warmupDailyCap } from "../../../packages/core/src/generated/marketingDevice.ts";
import { isOssDevBounty } from "../../../packages/core/src/generated/marketingPolicy.ts";
import { fileAt } from "../../../packages/core/src/runtime/files.ts";
import { installPendingPlatformStopQueue } from "../../../packages/core/src/runtime/platform-suppression.ts";
import { SQL, lockDatabaseMigrations } from "../../../packages/core/src/runtime/postgres.ts";
import {
  FIAT_CORRELATION_PREFIX,
  sameFiatPayoutClaim,
  type FiatPayoutAdmission,
  type FiatPayoutClaim,
  type FiatPayoutOutcome,
  type FiatPayoutState,
  type VerifiedFiatDestinations,
} from "./fiat-payout.ts";
import {
  APOLLO_SETTLEMENT_KEY_PREFIX,
  DATING_INTAKE_SOURCES,
  DEFAULT_DAILY_CAP_CENTS,
  DEFAULT_DAILY_OUTREACH_CAP,
  DEFAULT_DAILY_TURN_CAP,
  DEFAULT_MAX_TASK_CENTS,
  DEFAULT_MONTHLY_BUDGET_CENTS,
  DEFAULT_SLOP_CASH_CHAIN,
  DEFAULT_SLOP_CASH_REPO,
  isDatingIntakeSource,
  w9AnnualThresholdCents,
} from "./constants.ts";
import {
  PolicyViolationError,
  assertProofAndAdultForPayoutPolicy,
  assertSpendAuth,
  canTransitionGmailDraftStatus,
  deriveDeviceTelemetryStatus,
  deriveWarmupStage,
  deviceLeaseMaxSeconds,
  evaluateAgentTurnPolicy,
  evaluateApolloCredits,
  evaluateDeviceActionPolicy,
  evaluateLlmBudget,
  evaluateOutreachPolicy,
  evaluateProofPolicy,
  isAdultReading,
  isDeviceLeaseHeldByOther,
  keyedContactHash,
  minAgeReading,
  type LlmBudgetPolicyInput,
  platformPhoneHash,
} from "./policy.ts";
import {
  normalizeCityLaunchStage,
  type AgentAuthMode,
  type AgentStatus,
  type AntiFraudClaim,
  type AntiFraudClaimStatus,
  type ApolloCreditLedgerEntry,
  type ApolloCreditUsageSummary,
  type ApolloOperationKind,
  type AppId,
  type AttributionEvent,
  type BanditArm,
  type BanditArmStatus,
  type BdDeal,
  type BdDealStage,
  type BrandAppId,
  type BudgetEntry,
  type BudgetEntryType,
  type Campaign,
  type ChannelAccount,
  type CityLaunchStage,
  type CityPackOverride,
  type Clock,
  type ContactSuppressionRecord,
  type ContactTouchpoint,
  type ContactTouchpointStats,
  type ContactTouchSurface,
  type DailyLlmUsage,
  type DesireLaneId,
  type DeviceNode,
  type DeviceOperatingTelemetry,
  type DevicePlatform,
  type DeviceStatus,
  type DeviceWarmupStage,
  type EnrichmentCacheEntry,
  GMAIL_DRAFT_STATUSES,
  type GmailDraftStatus,
  isUnsentGmailDraft,
  outreachTelemetryTime,
  type HumanPartner,
  type HumanRole,
  type ImplementationTier,
  type IntakeCandidateRecord,
  type IntakeCandidateStatus,
  type IntakeScoreBreakdown,
  type LlmTrajectoryRecord,
  type LlmTrajectoryStatus,
  type MarketingAgent,
  type MarketingTask,
  type OperatorAuditEntry,
  type OutreachChannel,
  type OutreachDirection,
  type OutreachMessage,
  type OutreachStatus,
  type PayoutRail,
  type PersonaId,
  type PhoneLineType,
  type PlatformInteractionOutcome,
  type PlatformInteractionRecord,
  type ProofKind,
  type ProofSubmission,
  type ProofVerdict,
  type QrBatch,
  type QrBatchAssigneeType,
  type RiskDial,
  type RiskZone,
  type SlopCashHook,
  type SlopCashHookState,
  type SlopCashVaultChain,
  type SubscriptionProvider,
  type TaskKind,
  type TaskStatus,
  type VendorChannel,
  type VideoAsset,
  type VideoAssetStage,
  type VipProspect,
  type VipProspectStatus,
} from "./types.ts";

export { PolicyViolationError };

export interface PaginationFilter {
  limit?: number;
  offset?: number;
}

const DEFAULT_LIST_LIMIT = 200;
const MAX_LIST_LIMIT = 1_000;

function normalizePagination(filter?: PaginationFilter): { limit: number; offset: number } {
  const rawLimit = filter?.limit;
  const rawOffset = filter?.offset;
  const limit =
    rawLimit !== undefined && Number.isFinite(rawLimit) && rawLimit > 0
      ? Math.min(MAX_LIST_LIMIT, Math.round(rawLimit))
      : DEFAULT_LIST_LIMIT;
  const offset =
    rawOffset !== undefined && Number.isFinite(rawOffset) && rawOffset > 0
      ? Math.round(rawOffset)
      : 0;
  return { limit, offset };
}

function paginateArray<T>(items: T[], filter?: PaginationFilter): T[] {
  const { limit, offset } = normalizePagination(filter);
  return items.slice(offset, offset + limit);
}

function assertDispatchStatusUpdate(message: OutreachMessage, next: OutreachStatus): void {
  const isPostSendTerminal =
    (message.status === "sent" || message.status === "delivered") &&
    (next === "replied" || next === "bounced" || next === "delivered");
  if (isPostSendTerminal) return;
  if (message.gmailRecipient || message.status.startsWith("gmail_") || next.startsWith("gmail_")) {
    throw new Error("Gmail drafts require an operator review transition");
  }
}

const OUTREACH_SEND_RESERVED_REF = "reserved:outreach_send";

export interface ReserveOutreachSendOptions {
  readonly dailyOutreachCap?: number;
  readonly linkedHumanIds?: readonly string[];
  readonly lockdown?: boolean;
}

export interface ReserveOutreachSendResult {
  readonly allowed: boolean;
  readonly outreach: OutreachMessage;
  readonly blockedStatus?: "blocked_stop" | "blocked_policy";
  readonly reason?: string;
}

export interface CreateCampaignInput {
  id?: string;
  slug: string;
  name: string;
  city?: string;
  appId: AppId;
  desireLane?: DesireLaneId | null;
  riskZone?: RiskZone;
  riskDial?: RiskDial;
  monthlyBudgetCents?: number;
  dailyCapCents?: number;
  maxTaskCents?: number;
  billingArmed?: boolean;
  slopCashEnabled?: boolean;
  status?: Campaign["status"];
}

export interface UpdateCampaignInput {
  name?: string;
  city?: string;
  desireLane?: DesireLaneId | null;
  riskZone?: RiskZone;
  riskDial?: RiskDial;
  monthlyBudgetCents?: number;
  dailyCapCents?: number;
  maxTaskCents?: number;
  perTaskCapCents?: number;
  billingArmed?: boolean;
  slopCashEnabled?: boolean;
  status?: Campaign["status"];
  notes?: string | null;
}

export interface UpsertAgentInput {
  id?: string;
  personaId: PersonaId;
  displayName: string;
  appId: BrandAppId;
  provider: SubscriptionProvider;
  failoverProvider?: SubscriptionProvider | null;
  authMode?: AgentAuthMode;
  sessionRef?: string;
  sessionHealthy?: boolean;
  dailyTurnCap?: number;
  turnsUsedToday?: number;
  cooldownUntil?: string | null;
  status?: AgentStatus;
}

export interface ConsumeAgentTurnInput {
  agentId: string;
  campaignId?: string | null;
  targetHumanId?: string | null;
  targetStopped?: boolean;
  lockdown?: boolean;
}

export interface ConsumeAgentTurnResult {
  allowed: boolean;
  agent: MarketingAgent;
  reason?: string;
}

export interface UpsertDeviceInput {
  id?: string;
  label: string;
  platform: DevicePlatform;
  hostMachine?: string;
  serialOrUdid: string;
  assignedPersona?: PersonaId | null;
  simCarrier?: string | null;
  batteryPct?: number;
  tempC?: number;
  warmupDay?: number;
  warmupStage?: DeviceWarmupStage;
  dailyActionsUsed?: number;
  dailyActionCap?: number;
  leaseHolder?: string | null;
  leaseExpiresAt?: string | null;
  status?: DeviceStatus;
  preserveCounters?: boolean;
}

export interface DeviceTelemetryUpdate {
  batteryPct: number;
  tempC: number;
  warmupDay?: number;
  status?: DeviceStatus;
}

export interface RecordDeviceActionInput {
  deviceId: string;
  leaseHolder: string;
  lockdown?: boolean;
  targetHumanId?: string | null;
  targetStopped?: boolean;
  challengeDetected?: boolean;
  telemetry?: DeviceOperatingTelemetry;
}

export interface DeviceActionReceipt {
  allowed: boolean;
  device: DeviceNode;
  reason?: string;
}

export interface UpsertChannelAccountInput {
  id?: string;
  agentId: string;
  deviceId?: string | null;
  appId?: AppId;
  channel: OutreachChannel;
  handle: string;
  city?: string;
  warmupDay?: number;
  dailyOutreachCap?: number;
  sentToday?: number;
  status?: ChannelAccount["status"];
}

export interface HumanPartnerRecord extends HumanPartner {
  w9Verified?: boolean;
  w9VerifiedAt?: string | null;
}

export interface BdDealRecord extends BdDeal {
  auditDueAt?: string | null;
}

export interface VideoAssetRecord extends VideoAsset {
  sponsored?: boolean;
}

export interface UpsertDiscoveredLeadInput {
  id?: string;
  city: string;
  dedupeKey: string;
  source: string;
  category: string;
  title: string;
  url?: string | null;
  desireLane?: DesireLaneId | null;
  vertical?: BrandAppId;
  payload?: Record<string, unknown>;
  convertedEntityId?: string | null;
}

export interface PersistedDiscoveredLead {
  id: string;
  city: string;
  dedupeKey: string;
  source: string;
  category: string;
  title: string;
  url: string | null;
  desireLane: DesireLaneId | null;
  vertical: BrandAppId;
  payload: Record<string, unknown>;
  firstSeenAt: string;
  lastSeenAt: string;
  convertedEntityId: string | null;
}

export interface DesireLaneOverrideRecord {
  id: string;
  spec: Record<string, unknown>;
  enabled: boolean;
  updatedAt: string;
}

export interface UpsertHumanInput {
  id?: string;
  handleOrEmailHmac: string;
  phoneHash?: string | null;
  phoneE164?: string | null;
  contactEmail?: string | null;
  displayLabel: string;
  channel: OutreachChannel;
  role: HumanRole;
  city?: string;
  lowestAge?: number | null;
  w9Verified?: boolean;
  w9VerifiedAt?: string | null;
  stopped?: boolean;
  unstop?: boolean;
  banned?: boolean;
  stopReason?: string | null;
  dailySendsToday?: number;
  lastContactedAt?: string | null;
}

export interface CreateTaskInput {
  id?: string;
  campaignId: string;
  tier: ImplementationTier;
  taskKind: TaskKind;
  city?: string;
  desireLane?: DesireLaneId | null;
  title: string;
  briefText: string;
  vendorChannel: VendorChannel;
  assigneeHumanId?: string | null;
  assigneeAgeYears?: number | null;
  amountCents?: number;
  qrBatchCode?: string | null;
  dubShortUrl?: string | null;
  payoutRail?: PayoutRail;
  status?: TaskStatus;
  slopCashEnvEnabled?: boolean;
}

export interface UpdateTaskInput {
  title?: string;
  briefText?: string;
  assigneeHumanId?: string | null;
  assigneeAgeYears?: number | null;
  amountCents?: number;
  qrBatchCode?: string | null;
  dubShortUrl?: string | null;
  payoutRail?: PayoutRail;
  proofVerified?: boolean;
  status?: TaskStatus;
  paidAt?: string | null;
  slopCashEnvEnabled?: boolean;
}

export interface CreateProofInput {
  id?: string;
  taskId: string;
  proofKind: ProofKind;
  evidenceUrl?: string | null;
  checkinMediaHashes?: string[];
  qrScansCount?: number;
  verifiedSignupsCount?: number;
  ftcDisclosed?: boolean;
  geoTimeValid?: boolean;
  likenessReleaseOk?: boolean;
  verifierNotes?: string | null;
}

export interface EvaluateProofOptions {
  workerAge: number | null;
  workerBanned: boolean;
  shiftDone?: boolean;
  verifierNotes?: string | null;
}

export interface EvaluateProofResult {
  proof: ProofSubmission;
  task: MarketingTask;
  approved: boolean;
  reason?: string;
}

export interface CreateOutreachInput {
  id?: string;
  campaignId: string;
  agentId: string;
  humanId: string;
  phoneHash?: string | null;
  channelAccountId?: string | null;
  channel: OutreachChannel;
  direction?: OutreachDirection;
  tier: ImplementationTier;
  subject?: string | null;
  gmailRecipient?: string | null;
  bodySummary: string;
  leakCheckPass: boolean;
  desiredStatus?: "drafted" | "queued" | "gmail_pending" | "sent" | "delivered" | "blocked_stop" | "blocked_policy";
  externalRef?: string | null;
  dailyOutreachCap?: number;
}

interface OutreachMessageFilter extends PaginationFilter {
  campaignId?: string;
  humanId?: string;
  agentId?: string;
  status?: OutreachStatus;
  forAnalytics?: boolean;
}

type GmailDiscardStatus = Exclude<GmailDraftStatus, "gmail_opening">;

export interface CreateAttributionEventInput {
  id?: string;
  campaignId: string;
  taskId?: string | null;
  armId?: string | null;
  desireLane?: DesireLaneId | null;
  qrBatchCode?: string | null;
  dedupeKey?: string | null;
  eventKind: AttributionEvent["eventKind"];
  city?: string;
  appId: BrandAppId;
  count?: number;
  metadata?: Record<string, unknown>;
}

export type RecordedAttributionEvent = AttributionEvent & {
  replayed?: boolean;
  banditApplied?: boolean;
};

export interface AuthorizeSpendInput {
  campaignId: string;
  taskId?: string | null;
  adapterId: string;
  tier: ImplementationTier;
  amountCents: number;
  entryType: BudgetEntryType;
  adjustsEntryId?: string;
  idempotencyKey: string;
  externalRef?: string | null;
  useSlopCash?: boolean;
  slopCashEnvEnabled?: boolean;
  taskKind?: TaskKind;
  fromReserve?: boolean;
  allowUnarmedMockTwin?: boolean;
}

export interface AuthorizeSpendResult {
  entry: BudgetEntry;
  campaign: Campaign;
  replayed: boolean;
}

export interface MarkTaskPaidOptions {
  adapterId: string;
  idempotencyKey: string;
  externalRef?: string | null;
  slopCashEnvEnabled?: boolean;
  fromReserve?: boolean;
  annualW9Recheck?: { hasW9: boolean };
}

export interface UpsertSlopCashHookInput {
  id?: string;
  taskId: string;
  repoSlug?: string;
  issueNumber?: number | null;
  vaultChain?: SlopCashVaultChain;
  estimatedUsdcCents: number;
  hookState?: SlopCashHookState;
  externalTxHash?: string | null;
  enabled?: boolean;
}

export interface UpsertBanditArmInput {
  id?: string;
  campaignId: string;
  armKey: string;
  label: string;
  track: string;
  desireLane?: DesireLaneId | null;
  alpha?: number;
  beta?: number;
  weight?: number;
  spendCents?: number;
  signups?: number;
  verifiedOutcomes?: number;
  stopEvents?: number;
  totalContacts?: number;
  status?: BanditArmStatus;
}

export interface UpdateBanditArmInput {
  label?: string;
  desireLane?: DesireLaneId | null;
  alpha?: number;
  beta?: number;
  weight?: number;
  spendCents?: number;
  signups?: number;
  verifiedOutcomes?: number;
  stopEvents?: number;
  totalContacts?: number;
  status?: BanditArmStatus;
}

export interface CreateBdDealInput {
  id?: string;
  campaignId: string;
  city?: string;
  desireLane?: DesireLaneId | null;
  venueName: string;
  vertical: AppId;
  contactEmail?: string | null;
  businessPhone?: string | null;
  stage?: BdDealStage;
  offeredCents?: number;
  phoneCallbackVerified?: boolean;
  contractHash?: string | null;
  qrBatchId?: string | null;
  notes?: string | null;
  auditDueAt?: string | null;
}

export interface UpdateBdDealInput {
  desireLane?: DesireLaneId | null;
  venueName?: string;
  vertical?: AppId;
  contactEmail?: string | null;
  businessPhone?: string | null;
  stage?: BdDealStage;
  offeredCents?: number;
  phoneCallbackVerified?: boolean;
  contractHash?: string | null;
  qrBatchId?: string | null;
  notes?: string | null;
  auditDueAt?: string | null;
}

export interface CreateQrBatchInput {
  id?: string;
  campaignId: string;
  city?: string;
  batchCode: string;
  destinationUrl: string;
  dubLinkId?: string | null;
  printQty?: number;
  assignedToType?: QrBatchAssigneeType | null;
  assignedToId?: string | null;
  scans?: number;
  verifiedSignups?: number;
}

export interface UpdateQrBatchInput {
  destinationUrl?: string;
  dubLinkId?: string | null;
  printQty?: number;
  assignedToType?: QrBatchAssigneeType | null;
  assignedToId?: string | null;
  scans?: number;
  verifiedSignups?: number;
}

export interface CreateVipProspectInput {
  id?: string;
  campaignId: string;
  city?: string;
  desireLane?: DesireLaneId | null;
  name: string;
  archetype: string;
  organization?: string | null;
  publicSource: string;
  sourceUrl?: string | null;
  prestigeScore?: number;
  contactEmail?: string | null;
  inviteDraft?: string | null;
  status?: VipProspectStatus;
}

export interface UpdateVipProspectInput {
  name?: string;
  desireLane?: DesireLaneId | null;
  archetype?: string;
  organization?: string | null;
  sourceUrl?: string | null;
  prestigeScore?: number;
  contactEmail?: string | null;
  inviteDraft?: string | null;
  status?: VipProspectStatus;
}

export interface CreateVideoAssetInput {
  id?: string;
  campaignId: string;
  agentId?: string | null;
  desireLane?: DesireLaneId | null;
  title: string;
  hook: string;
  script: string;
  stage?: VideoAssetStage;
  videoUrl?: string | null;
  platform?: string | null;
  views?: number;
  retention3sPct?: number;
  signups?: number;
  ftcDisclosed?: boolean;
  sponsored?: boolean;
}

export interface UpdateVideoAssetInput {
  agentId?: string | null;
  desireLane?: DesireLaneId | null;
  title?: string;
  hook?: string;
  script?: string;
  stage?: VideoAssetStage;
  videoUrl?: string | null;
  platform?: string | null;
  views?: number;
  retention3sPct?: number;
  signups?: number;
  ftcDisclosed?: boolean;
  sponsored?: boolean;
}

type LlmTurnEstimate = Omit<LlmBudgetPolicyInput, "tokensUsedToday" | "costMicrosToday">;

export interface LlmBudgetReservation {
  id: string;
  admittedAt: string;
}

export type ReserveLlmTurnResult =
  | { kind: "budget_blocked"; reason: string }
  | { kind: "agent_blocked"; agent: MarketingAgent; reason?: string }
  | { kind: "reserved"; agent: MarketingAgent; reservation: LlmBudgetReservation };

export type RecordLlmTrajectoryStatus =
  | LlmTrajectoryStatus
  | "cache_hit"
  | "deterministic_skip"
  | "budget_denied";

export interface RecordLlmTrajectoryInput {
  id?: string;
  agentId?: string | null;
  campaignId?: string | null;
  provider: string;
  model: string;
  promptHash: string;
  inputTokens: number;
  outputTokens: number;
  cached?: boolean;
  costMicros: number;
  latencyMs?: number;
  status: RecordLlmTrajectoryStatus;
  failoverChain?: string | null;
  leakBlocked?: boolean;
}

export interface CampaignStopStats {
  contactedHumans: number;
  stoppedHumans: number;
  stopRateBps: number;
}

const OUTREACH_CONTACT_STATES: readonly OutreachStatus[] = ["sent", "delivered", "replied"];

export interface BanditArmBatchUpdate {
  id: string;
  alpha: number;
  beta: number;
  weight: number;
  status: BanditArmStatus;
}

export interface CreateAntiFraudClaimInput {
  id?: string;
  campaignId: string;
  personKey: string;
  workerId?: string | null;
  taskId?: string | null;
  phoneLineType?: PhoneLineType;
  mediaHash?: string | null;
  clusterId?: string | null;
  vestingTier?: number;
  amountCents: number;
  status?: AntiFraudClaimStatus;
  reason?: string | null;
}

export interface UpdateAntiFraudClaimInput {
  clusterId?: string | null;
  vestingTier?: number;
  amountCents?: number;
  status?: AntiFraudClaimStatus;
  reason?: string | null;
}

export interface MarketingOverview {
  generatedAt: string;
  campaigns: {
    total: number;
    active: number;
    billingArmedCount: number;
    lockdownCount: number;
    slopCashEnabledCount: number;
  };
  budget: {
    monthlyBudgetCents: number;
    dailyCapCents: number;
    reservedCents: number;
    spentCents: number;
    dailySpentCents: number;
    remainingMonthlyCents: number;
  };
  agents: {
    total: number;
    healthy: number;
    paused: number;
    rateLimited: number;
    turnsUsedToday: number;
    dailyTurnCapTotal: number;
    byProvider: Record<SubscriptionProvider, number>;
  };
  devices: {
    total: number;
    online: number;
    leased: number;
    needsTakeover: number;
    actionsUsedToday: number;
  };
  humans: {
    total: number;
    stopped: number;
    banned: number;
    verifiedAdults: number;
  };
  tasks: {
    total: number;
    open: number;
    proofVerified: number;
    paid: number;
    disputed: number;
  };
  proofs: {
    total: number;
    pending: number;
    verified: number;
    rejected: number;
  };
  outreach: {
    total: number;
    queued: number;
    sent: number;
    blockedStop: number;
    blockedPolicy: number;
  };
  attribution: {
    qrScans: number;
    siteVisits: number;
    signupsStarted: number;
    verifiedAdultSignups: number;
    videoViews: number;
    blendedCpaCents: number | null;
    cpaHistoryCents: number[];
  };
  slopCashHooks: {
    total: number;
    disabledStubCount: number;
    settledCount: number;
  };
}

export interface DesireLaneAggregate {
  lane: string;
  campaigns: number;
  tasks: number;
  arms: number;
  deals: number;
  vips: number;
  videos: number;
  spendCents: number;
  signups: number;
  verifiedOutcomes: number;
}

export interface CityReadinessAggregate {
  city: string;
  campaigns: number;
  activeCampaigns: number;
  tasks: number;
  dealsLive: number;
  dealsTotal: number;
  vips: number;
  qrBatches: number;
  verifiedSignups: number;
  spentCents: number;
  monthlyBudgetCents: number;
}

export interface RecordOperatorAuditInput {
  id?: string;
  actor: string;
  action: string;
  targetType?: string | null;
  targetId?: string | null;
  detail?: Record<string, unknown>;
}

interface RecordContactSuppressionInput {
  contactHash: string;
  reason: string;
  sourceChannel: string;
  isMinor?: boolean;
  minorPhoneE164?: string | null;
}

interface ApolloCreditHoldInput {
  campaignId: string | null;
  operation: "people_match" | "org_enrich";
  lookupKey: string;
  costCents: number;
  dailyCreditCap: number;
  monthlyCreditCap: number;
  allowUnarmedMockTwin?: boolean;
}

type ApolloCreditAdmission =
  | { kind: "held"; id: string }
  | { kind: "cached"; entry: EnrichmentCacheEntry }
  | { kind: "blocked"; reason: string };

function apolloHoldDenied(
  input: ApolloCreditHoldInput,
  usage: ApolloCreditUsageSummary,
  billingArmed: boolean,
  lockdown: boolean,
): string | null {
  const decision = evaluateApolloCredits({
    creditsUsedToday: usage.creditsUsedToday + usage.creditsHeld,
    creditsUsedMonth: usage.creditsUsedMonth + usage.creditsHeld,
    requestedCredits: 1,
    dailyCreditCap: input.dailyCreditCap,
    monthlyCreditCap: input.monthlyCreditCap,
    billingArmed,
    lockdown,
    isSuppressed: false,
    isKnownMinor: false,
  });
  return decision.allowed ? null : decision.reason ?? "apollo_credits_blocked";
}

export interface MarketingStore {
  readonly clock: Clock;
  close(): Promise<void>;
  getSql(): SQL | null;
  hasVerifiedFiatDestinations?(): boolean;

  createCampaign(input: CreateCampaignInput): Promise<Campaign>;
  getCampaign(id: string): Promise<Campaign | null>;
  getCampaignBySlug(slug: string): Promise<Campaign | null>;
  listCampaigns(
    filter?: { city?: string; appId?: AppId; status?: Campaign["status"] } & PaginationFilter,
  ): Promise<Campaign[]>;
  updateCampaign(id: string, patch: UpdateCampaignInput): Promise<Campaign>;
  setRiskDial(id: string, riskDial: RiskDial, billingArmed?: boolean): Promise<Campaign>;

  upsertAgent(input: UpsertAgentInput): Promise<MarketingAgent>;
  getAgent(id: string): Promise<MarketingAgent | null>;
  getAgentByPersona(personaId: PersonaId): Promise<MarketingAgent | null>;
  listAgents(filter?: PaginationFilter): Promise<MarketingAgent[]>;
  updateAgent(
    id: string,
    patch: Partial<Omit<MarketingAgent, "id" | "personaId">>,
  ): Promise<MarketingAgent>;
  consumeAgentTurn(input: ConsumeAgentTurnInput): Promise<ConsumeAgentTurnResult>;
  recordAgentTurn(input: ConsumeAgentTurnInput): Promise<ConsumeAgentTurnResult>;

  upsertDevice(input: UpsertDeviceInput): Promise<DeviceNode>;
  getDevice(id: string): Promise<DeviceNode | null>;
  listDevices(filter?: PaginationFilter): Promise<DeviceNode[]>;
  updateDeviceTelemetry(id: string, update: DeviceTelemetryUpdate): Promise<DeviceNode>;
  acquireDeviceLease(
    id: string,
    leaseHolder: string,
    ttlMs: number,
    opts?: { lockdown?: boolean; targetStopped?: boolean },
  ): Promise<DeviceNode>;
  releaseDeviceLease(id: string, leaseHolder?: string): Promise<DeviceNode>;
  sweepExpiredDeviceLeases(): Promise<number>;
  recordDeviceAction(input: RecordDeviceActionInput): Promise<DeviceActionReceipt>;

  upsertChannelAccount(input: UpsertChannelAccountInput): Promise<ChannelAccount>;
  getChannelAccount(id: string): Promise<ChannelAccount | null>;
  listChannelAccounts(
    filter?: { agentId?: string; channel?: OutreachChannel } & PaginationFilter,
  ): Promise<ChannelAccount[]>;

  upsertHuman(input: UpsertHumanInput): Promise<HumanPartnerRecord>;
  getHuman(id: string): Promise<HumanPartnerRecord | null>;
  getHumanByHmac(handleOrEmailHmac: string): Promise<HumanPartnerRecord | null>;
  getHumanPhoneHash?(id: string): Promise<string | null>;
  getHumanPlatformPhoneHash(id: string): Promise<string | null>;
  listPlatformPhoneHashesForEmail(normalizedEmail: string): Promise<readonly string[]>;
  hasKnownContactEmails?(emails: readonly string[]): Promise<Set<string>>;
  isPhoneHashSuppressed?(phoneHash: string): Promise<boolean>;
  listHumans(
    filter?: { city?: string; role?: HumanRole; stopped?: boolean } & PaginationFilter,
  ): Promise<HumanPartnerRecord[]>;
  runContactStop<T>(run: (db?: SQL) => Promise<T>): Promise<T>;
  markHumanStopped(id: string, reason: string, db?: SQL): Promise<{ human: HumanPartnerRecord; platformPhoneHash: string | null }>;
  markHumanBanned(id: string, reason: string): Promise<HumanPartnerRecord>;
  recordHumanAge(id: string, age: number): Promise<HumanPartnerRecord>;
  markHumanW9Verified(id: string, verified: boolean, verifiedAt?: string | null): Promise<HumanPartnerRecord>;
  isHumanW9Verified(id: string): Promise<boolean>;

  createTask(input: CreateTaskInput): Promise<MarketingTask>;
  getTask(id: string): Promise<MarketingTask | null>;
  listTasks(
    filter?: {
      campaignId?: string;
      status?: TaskStatus;
      taskKind?: TaskKind;
      city?: string;
    } & PaginationFilter,
  ): Promise<MarketingTask[]>;
  updateTask(id: string, patch: UpdateTaskInput): Promise<MarketingTask>;
  markTaskPaid(
    taskId: string,
    opts: MarkTaskPaidOptions,
  ): Promise<{ task: MarketingTask; entry: BudgetEntry; campaign: Campaign }>;
  claimFiatPayout(input: { taskId: string; proofId: string }): Promise<FiatPayoutAdmission>;
  readPendingFiatPayout(taskId: string): Promise<FiatPayoutClaim | null>;
  finishFiatPayout(claim: FiatPayoutClaim, outcome: FiatPayoutOutcome): Promise<FiatPayoutState>;

  createProof(input: CreateProofInput): Promise<ProofSubmission>;
  getProof(id: string): Promise<ProofSubmission | null>;
  listProofs(
    filter?: { taskId?: string; verdict?: ProofVerdict } & PaginationFilter,
  ): Promise<ProofSubmission[]>;
  evaluateProof(proofId: string, opts: EvaluateProofOptions): Promise<EvaluateProofResult>;

  createOutreachMessage(input: CreateOutreachInput): Promise<OutreachMessage>;
  getOutreachMessage(id: string): Promise<OutreachMessage | null>;
  getOutreachMessageByExternalRef(externalRef: string): Promise<OutreachMessage | null>;
  transitionGmailDraft(
    id: string,
    from: GmailDraftStatus,
    to: GmailDraftStatus | "blocked_stop" | "blocked_policy",
    openingBefore?: Date,
  ): Promise<OutreachMessage | null>;
  finishGmailDraft(
    id: string,
    outcome: "sent" | "discarded",
    expectedStatus?: GmailDiscardStatus,
    externalRef?: string | null,
  ): Promise<OutreachMessage | null>;
  listOutreachMessages(filter?: OutreachMessageFilter): Promise<OutreachMessage[]>;
  updateOutreachStatus(
    id: string,
    status: OutreachStatus,
    externalRef?: string | null,
    dailyOutreachCap?: number,
  ): Promise<OutreachMessage>;
  reserveOutreachSend?(
    id: string,
    opts?: ReserveOutreachSendOptions,
  ): Promise<ReserveOutreachSendResult>;

  recordAttributionEvent(input: CreateAttributionEventInput): Promise<RecordedAttributionEvent>;
  listAttributionEvents(
    filter?: {
      campaignId?: string;
      taskId?: string;
      qrBatchCode?: string;
      appId?: BrandAppId;
    } & PaginationFilter,
  ): Promise<AttributionEvent[]>;

  authorizeSpend(input: AuthorizeSpendInput): Promise<AuthorizeSpendResult>;
  listBudgetEntries(
    filter?: {
      campaignId?: string;
      taskId?: string;
      entryType?: BudgetEntryType;
    } & PaginationFilter,
  ): Promise<BudgetEntry[]>;
  listBudgetLedger(
    filter?: {
      campaignId?: string;
      taskId?: string;
      entryType?: BudgetEntryType;
    } & PaginationFilter,
  ): Promise<BudgetEntry[]>;

  upsertSlopCashHook(input: UpsertSlopCashHookInput): Promise<SlopCashHook>;
  getSlopCashHookByTask(taskId: string): Promise<SlopCashHook | null>;
  listSlopCashHooks(filter?: PaginationFilter): Promise<SlopCashHook[]>;

  // Pass-2 tables CRUD
  upsertBanditArm(input: UpsertBanditArmInput): Promise<BanditArm>;
  getBanditArm(id: string): Promise<BanditArm | null>;
  listBanditArms(
    filter?: string | ({ campaignId?: string; status?: BanditArmStatus } & PaginationFilter),
  ): Promise<BanditArm[]>;
  updateBanditArm(id: string, patch: UpdateBanditArmInput): Promise<BanditArm>;

  createBdDeal(input: CreateBdDealInput): Promise<BdDealRecord>;
  getBdDeal(id: string): Promise<BdDealRecord | null>;
  listBdDeals(
    filter?: { campaignId?: string; city?: string; stage?: BdDealStage } & PaginationFilter,
  ): Promise<BdDealRecord[]>;
  updateBdDeal(id: string, patch: UpdateBdDealInput): Promise<BdDealRecord>;
  listDueBdAudits(
    nowIso?: string,
    filter?: { campaignId?: string; city?: string } & PaginationFilter,
  ): Promise<BdDealRecord[]>;

  createQrBatch(input: CreateQrBatchInput): Promise<QrBatch>;
  getQrBatch(id: string): Promise<QrBatch | null>;
  getQrBatchByCode(batchCode: string): Promise<QrBatch | null>;
  listQrBatches(
    filter?: {
      campaignId?: string;
      city?: string;
      assignedToType?: QrBatchAssigneeType;
    } & PaginationFilter,
  ): Promise<QrBatch[]>;
  updateQrBatch(id: string, patch: UpdateQrBatchInput): Promise<QrBatch>;

  createVipProspect(input: CreateVipProspectInput): Promise<VipProspect>;
  getVipProspect(id: string): Promise<VipProspect | null>;
  listVipProspects(
    filter?: {
      campaignId?: string;
      city?: string;
      archetype?: string;
      status?: VipProspectStatus;
    } & PaginationFilter,
  ): Promise<VipProspect[]>;
  updateVipProspect(id: string, patch: UpdateVipProspectInput): Promise<VipProspect>;

  createVideoAsset(input: CreateVideoAssetInput): Promise<VideoAssetRecord>;
  getVideoAsset(id: string): Promise<VideoAssetRecord | null>;
  listVideoAssets(
    filter?: { campaignId?: string; agentId?: string; stage?: VideoAssetStage } & PaginationFilter,
  ): Promise<VideoAssetRecord[]>;
  updateVideoAsset(id: string, patch: UpdateVideoAssetInput): Promise<VideoAssetRecord>;

  createAntiFraudClaim(input: CreateAntiFraudClaimInput): Promise<AntiFraudClaim>;
  getAntiFraudClaim(id: string): Promise<AntiFraudClaim | null>;
  listAntiFraudClaims(
    filter?: {
      campaignId?: string;
      personKey?: string;
      workerId?: string;
      status?: AntiFraudClaimStatus;
    } & PaginationFilter,
  ): Promise<AntiFraudClaim[]>;
  updateAntiFraudClaim(id: string, patch: UpdateAntiFraudClaimInput): Promise<AntiFraudClaim>;
  getAnnualWorkerPaidCents(workerId: string, year: number): Promise<number>;
  getLifetimePersonBonusCents(personKey: string): Promise<number>;
  hasMediaHash(mediaHash: string, excludeTaskId?: string): Promise<boolean>;

  // Pass-3 Contract 4 methods
  reserveLlmTurn(agentId: string, budget: LlmTurnEstimate): Promise<ReserveLlmTurnResult>;
  recordLlmTrajectory(input: RecordLlmTrajectoryInput, reservation?: LlmBudgetReservation): Promise<LlmTrajectoryRecord>;
  listLlmTrajectories(filter?: {
    agentId?: string;
    campaignId?: string;
    limit?: number;
    offset?: number;
  }): Promise<LlmTrajectoryRecord[]>;
  getDailyLlmUsage(filter?: {
    agentId?: string;
    campaignId?: string;
    dayIso?: string;
  }): Promise<DailyLlmUsage>;
  isContactSuppressed(contactHash: string): Promise<ContactSuppressionRecord | null>;
  listContactSuppressions(limit?: number, offset?: number): Promise<ContactSuppressionRecord[]>;
  recordContactSuppression(input: RecordContactSuppressionInput, db?: SQL): Promise<ContactSuppressionRecord>;
  deleteContactSuppression(contactHash: string): Promise<{ deleted: boolean; refusedMinor?: boolean }>;
  getContactTouchpointStats(contactHash: string, nowMs: number): Promise<ContactTouchpointStats>;
  recordContactTouchpoint(input: {
    contactHash: string;
    campaignId?: string | null;
    surface: ContactTouchSurface;
    isCold: boolean;
    answered?: boolean;
  }): Promise<void>;
  getCampaignStopStats(campaignId: string): Promise<CampaignStopStats>;
  quarantineClaimsBatch(
    ids: readonly string[],
    clusterId: string,
    reason: string,
  ): Promise<number>;
  updateBanditArmsBatch(updates: readonly BanditArmBatchUpdate[]): Promise<BanditArm[]>;
  upsertCityPack(
    code: string,
    stage: CityLaunchStage,
    config: Record<string, unknown>,
  ): Promise<CityPackOverride>;
  listCityPacksOverrides(): Promise<CityPackOverride[]>;
  upsertDiscoveredLead(input: UpsertDiscoveredLeadInput): Promise<PersistedDiscoveredLead>;
  listDiscoveredLeads(
    filter?: {
      city?: string;
      category?: string;
      desireLane?: string;
      vertical?: BrandAppId;
      unconvertedOnly?: boolean;
    } & PaginationFilter,
  ): Promise<PersistedDiscoveredLead[]>;
  upsertDesireLaneOverride(
    id: string,
    spec: Record<string, unknown>,
    enabled?: boolean,
  ): Promise<DesireLaneOverrideRecord>;
  listDesireLaneOverrides(filter?: { enabledOnly?: boolean }): Promise<DesireLaneOverrideRecord[]>;

  cancelPendingOutreachForContact(opts: {
    humanIds?: readonly string[];
    contactHash?: string | null;
    contactHashes?: readonly string[];
    contactEmail?: string | null;
    reason?: string;
    markStopped?: boolean;
  }, db?: SQL): Promise<number>;
  resolveCrossChannelContact?(opts: {
    humanIds?: readonly string[];
    contactHashes?: readonly string[];
    contactEmail?: string | null;
    handleHint?: string | null;
  }): Promise<{
    humanIds: string[];
    contactHashes: string[];
    emails: string[];
    platformPhoneHashes: string[];
    vipIds: string[];
    bdDealIds: string[];
  }>;
  incrementQrBatchStats(
    batchCode: string,
    delta: { scans?: number; verifiedSignups?: number },
  ): Promise<QrBatch | null>;
  recordOperatorAudit(input: RecordOperatorAuditInput): Promise<OperatorAuditEntry>;
  listOperatorAudit(limit?: number): Promise<OperatorAuditEntry[]>;
  getDesireLaneAggregates(campaignId?: string): Promise<DesireLaneAggregate[]>;
  getCityReadinessAggregates(): Promise<CityReadinessAggregate[]>;

  // Pass-4 Apollo enrichment cache, credit ledger, 10-platform interactions, and quality intake
  getEnrichmentCache(cacheKey: string, nowMs: number): Promise<EnrichmentCacheEntry | null>;
  upsertEnrichmentCache(entry: EnrichmentCacheEntry): Promise<EnrichmentCacheEntry>;
  purgeEnrichmentCacheByContactHash(contactHash: string): Promise<number>;
  recordApolloCredit(
    input: Omit<ApolloCreditLedgerEntry, "id" | "createdAt">,
  ): Promise<ApolloCreditLedgerEntry>;
  getApolloCreditUsage(nowMs: number): Promise<ApolloCreditUsageSummary>;
  holdApolloCredit(input: ApolloCreditHoldInput): Promise<ApolloCreditAdmission>;
  settleApolloCredit(id: string, credits: 0 | 1, cache?: EnrichmentCacheEntry, coreCostApp?: BrandAppId): Promise<void>;
  recordPlatformInteraction(
    input: Omit<PlatformInteractionRecord, "id" | "createdAt">,
  ): Promise<PlatformInteractionRecord>;
  listPlatformInteractions(filter?: {
    campaignId?: string;
    platform?: PlatformInteractionRecord["platform"];
    channelAccountId?: string;
    contactHash?: string;
    limit?: number;
    offset?: number;
  }): Promise<PlatformInteractionRecord[]>;
  upsertIntakeCandidate(
    input: Omit<IntakeCandidateRecord, "id" | "createdAt" | "updatedAt" | "desireLane"> & {
      id?: string;
      desireLane?: DesireLaneId | null;
    },
  ): Promise<IntakeCandidateRecord>;
  getIntakeCandidate(id: string): Promise<IntakeCandidateRecord | null>;
  getIntakeCandidateByHash(contactHash: string): Promise<IntakeCandidateRecord | null>;
  listIntakeCandidates(filter?: {
    campaignId?: string;
    city?: string;
    status?: IntakeCandidateStatus;
    limit?: number;
    offset?: number;
  }): Promise<IntakeCandidateRecord[]>;
  updateIntakeCandidate(
    id: string,
    patch: Partial<
      Pick<
        IntakeCandidateRecord,
        | "qualityScore"
        | "scoreBreakdown"
        | "valueDelivered"
        | "explicitPositiveSignal"
        | "inviteAttempts"
        | "status"
        | "statedAge"
      >
    >,
  ): Promise<IntakeCandidateRecord>;
  recordIntakeInvite(candidate: IntakeCandidateRecord): Promise<IntakeCandidateRecord | null>;

  getRuntimeState<T = Record<string, unknown>>(stateKey: string): Promise<T | null>;
  setRuntimeState(stateKey: string, state: unknown): Promise<void>;
  deleteRuntimeState(stateKey: string): Promise<void>;
  verifyDtmfChallengeAtomic?<TChallenge extends { failedAttempts?: number }>(
    stateKey: string,
    verifyFn: (challenge: TChallenge) => { readonly verified: boolean; readonly reason?: string },
    maxFailedAttempts: number,
  ): Promise<{ readonly verified: boolean; readonly reason?: string }>;
  applyBanditObservationAtomic?(
    campaignId: string,
    computeUpdate: (arms: BanditArm[]) => UpsertBanditArmInput | null,
  ): Promise<BanditArm | null>;

  upsertAnalyticsRollup(input: {
    rollupKey: string;
    rollupKind: AnalyticsRollupKind;
    city?: string | null;
    appId?: string | null;
    bucketDay?: string | null;
    metrics: Record<string, unknown>;
  }): Promise<AnalyticsRollupRecord>;
  getAnalyticsRollup(rollupKey: string): Promise<AnalyticsRollupRecord | null>;
  listAnalyticsRollups(filter?: {
    rollupKind?: AnalyticsRollupKind;
    city?: string;
    limit?: number;
  }): Promise<AnalyticsRollupRecord[]>;

  upsertTrajectoryManifest(input: PersistedTrajectoryManifestInput): Promise<PersistedTrajectoryManifest>;
  getTrajectoryManifest(traceId: string): Promise<PersistedTrajectoryManifest | null>;
  listTrajectoryManifests(filter?: {
    appId?: string;
    kind?: string;
    status?: string;
    flag?: string;
    limit?: number;
  }): Promise<PersistedTrajectoryManifest[]>;

  createAdCampaign(input: CreateAdCampaignInput): Promise<AdCampaignRecord>;
  getAdCampaign(id: string): Promise<AdCampaignRecord | null>;
  listAdCampaigns(filter?: {
    platform?: AdCampaignPlatform;
    status?: AdCampaignStatus;
    city?: string;
    limit?: number;
  }): Promise<AdCampaignRecord[]>;
  updateAdCampaignStatus(
    id: string,
    patch: { status: AdCampaignStatus; externalRef?: string | null; metadata?: Record<string, unknown> },
  ): Promise<AdCampaignRecord>;

  resolveDeviceTakeover(
    deviceId: string,
    input?: { resolution?: "completed" | "dismissed"; note?: string | null },
  ): Promise<DeviceNode>;

  resetDailyCounters(): Promise<void>;
  getOverview(campaignId?: string): Promise<MarketingOverview>;
}

export type AnalyticsRollupKind =
  | "funnel"
  | "cohorts"
  | "attribution"
  | "heatmap"
  | "timeseries"
  | "safety"
  | "supply_demand";

export interface AnalyticsRollupRecord {
  rollupKey: string;
  rollupKind: AnalyticsRollupKind;
  city: string | null;
  appId: string | null;
  bucketDay: string | null;
  metrics: Record<string, unknown>;
  updatedAt: string;
}

export interface PersistedTrajectoryManifestInput {
  traceId: string;
  appId?: string;
  kind?: string;
  entityId?: string | null;
  status?: string;
  startedAt: number;
  endedAt?: number | null;
  spanCount?: number;
  flags?: readonly string[];
  manifest?: Record<string, unknown>;
}

export interface PersistedTrajectoryManifest {
  traceId: string;
  appId: string;
  kind: string;
  entityId: string | null;
  status: string;
  startedAt: number;
  endedAt: number | null;
  spanCount: number;
  flags: string[];
  manifest: Record<string, unknown>;
  updatedAt: string;
}

export type AdCampaignPlatform = "meta" | "google" | "tiktok" | "reddit" | "x";
export type AdCampaignStatus = "active" | "paused" | "dry_run" | "failed";

export interface CreateAdCampaignInput {
  id?: string;
  platform: AdCampaignPlatform;
  appId: AppId;
  city: string;
  name: string;
  dailyBudgetCents: number;
  destinationUrl: string;
  status?: AdCampaignStatus;
  externalRef?: string | null;
  campaignId?: string | null;
  metadata?: Record<string, unknown>;
}

export interface AdCampaignRecord {
  id: string;
  platform: AdCampaignPlatform;
  appId: AppId;
  city: string;
  name: string;
  dailyBudgetCents: number;
  destinationUrl: string;
  status: AdCampaignStatus;
  externalRef: string | null;
  campaignId: string | null;
  metadata: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

const MAX_MEMORY_APPEND_ITEMS = 5_000;

const VERIFIED_OUTCOME_EVENT_KINDS: ReadonlySet<AttributionEvent["eventKind"]> = new Set([
  "signup_verified_adult",
  "first_match_accepted",
  "irl_meeting_confirmed",
  "second_meetup_retained",
  "intro_or_hire_unlocked",
  "t3_match_verified",
]);

function trimMapFifo<K, V>(map: Map<K, V>, max: number): void {
  while (map.size > max) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

function normalizeTrajectoryStatus(
  status: RecordLlmTrajectoryStatus,
): { status: LlmTrajectoryStatus; cached: boolean } {
  if (status === "cache_hit" || status === "deterministic_skip" || status === "cached") {
    return { status: "cached", cached: true };
  }
  if (status === "budget_denied" || status === "budget_blocked") {
    return { status: "budget_blocked", cached: false };
  }
  return { status, cached: false };
}

const HIRED_OR_LATER_STATUSES: ReadonlySet<TaskStatus> = new Set([
  "hired",
  "shift_active",
  "proof_submitted",
  "proof_verified",
  "payout_queued",
  "pending_settlement",
  "paid",
]);

function workerContactHashes(human: HumanPartner, hashKey?: string): string[] {
  const emailHash = human.contactEmail
    ? keyedContactHash("email", human.contactEmail, hashKey ? { PLATFORM_HASH_KEY: hashKey } : undefined)
    : null;
  return emailHash ? [human.handleOrEmailHmac, emailHash] : [human.handleOrEmailHmac];
}

function assertNoMinorWorkerDecision(isKnownMinor: boolean): void {
  if (isKnownMinor) {
    throw new PolicyViolationError(
      "UNDERAGE_OR_UNKNOWN_WORKER", "inv_adult_only_paid", "The worker has a recorded minor contact decision.",
    );
  }
}

function isoNow(clock: Clock): string {
  return new Date(clock.now()).toISOString();
}

function utcDayStartIso(clock: Clock): string {
  const d = new Date(clock.now());
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate())).toISOString();
}

function deviceActionUtcDay(nowMs: number): number {
  return Math.floor(nowMs / DAY);
}

function deviceActionsForDay(used: number, recordedDay: number, currentDay: number): number {
  return recordedDay < currentDay ? 0 : used;
}

function defaultId(): string {
  return randomUUID();
}

function validPersistableAge(age: number | null | undefined): number | null {
  if (typeof age !== "number" || !Number.isInteger(age)) return null;
  if (age < 0 || age > 120) return null;
  return age;
}

function sortProofsVerifiedFirst(a: ProofSubmission, b: ProofSubmission): number {
  const aVer = a.verdict === "verified" ? 1 : 0;
  const bVer = b.verdict === "verified" ? 1 : 0;
  if (bVer !== aVer) return bVer - aVer;
  const cmp = b.createdAt.localeCompare(a.createdAt);
  if (cmp !== 0) return cmp;
  return b.id.localeCompare(a.id);
}

function computeCpaHistoryCents(
  nowIso: string,
  budgetEntries: readonly BudgetEntry[],
  attribution: readonly AttributionEvent[],
  fallbackBlended: number | null,
  days = 14,
): number[] {
  const nowDayMs = Date.parse(`${nowIso.slice(0, 10)}T00:00:00.000Z`);
  if (!Number.isFinite(nowDayMs)) return fallbackBlended !== null ? [fallbackBlended] : [];
  const spendByDay = new Map<string, number>();
  for (const entry of budgetEntries) {
    if (entry.entryType !== "commit" && entry.entryType !== "refund") continue;
    const day = entry.createdAt.slice(0, 10);
    const delta = entry.entryType === "refund" ? -entry.amountCents : entry.amountCents;
    spendByDay.set(day, (spendByDay.get(day) ?? 0) + delta);
  }
  const signupsByDay = new Map<string, number>();
  for (const ev of attribution) {
    if (ev.eventKind !== "signup_verified_adult") continue;
    const day = ev.createdAt.slice(0, 10);
    signupsByDay.set(day, (signupsByDay.get(day) ?? 0) + ev.count);
  }
  const history: number[] = [];
  let cumSpend = 0;
  let cumSignups = 0;
  for (let i = days - 1; i >= 0; i -= 1) {
    const day = new Date(nowDayMs - i * 86_400_000).toISOString().slice(0, 10);
    cumSpend = Math.max(0, cumSpend + (spendByDay.get(day) ?? 0));
    cumSignups += signupsByDay.get(day) ?? 0;
    if (cumSignups > 0) {
      history.push(Math.round(cumSpend / cumSignups));
    } else if (history.length > 0) {
      history.push(history[history.length - 1] ?? 0);
    }
  }
  if (history.length === 0 && fallbackBlended !== null) {
    return [fallbackBlended];
  }
  return history;
}

function buildOverview(
  nowIso: string,
  campaigns: Campaign[],
  agents: MarketingAgent[],
  devices: DeviceNode[],
  humans: HumanPartner[],
  tasks: MarketingTask[],
  proofs: ProofSubmission[],
  outreach: OutreachMessage[],
  attribution: AttributionEvent[],
  hooks: SlopCashHook[],
  budgetEntries: readonly BudgetEntry[] = [],
): MarketingOverview {
  const monthlyBudgetCents = campaigns.reduce((s, c) => s + c.monthlyBudgetCents, 0);
  const dailyCapCents = campaigns.reduce((s, c) => s + c.dailyCapCents, 0);
  const reservedCents = campaigns.reduce((s, c) => s + c.reservedCents, 0);
  const spentCents = campaigns.reduce((s, c) => s + c.spentCents, 0);
  const dailySpentCents = campaigns.reduce((s, c) => s + c.dailySpentCents, 0);

  const byProvider: Record<SubscriptionProvider, number> = {
    chatgpt: 0,
    claude: 0,
    gemini: 0,
    surplus: 0,
  };
  for (const a of agents) byProvider[a.provider] += 1;

  let qrScans = 0;
  let siteVisits = 0;
  let signupsStarted = 0;
  let verifiedAdultSignups = 0;
  let videoViews = 0;
  for (const e of attribution) {
    if (e.eventKind === "qr_scan") qrScans += e.count;
    else if (e.eventKind === "site_visit" || e.eventKind === "link_click") siteVisits += e.count;
    else if (e.eventKind === "signup_started") signupsStarted += e.count;
    else if (e.eventKind === "signup_verified_adult") verifiedAdultSignups += e.count;
    else if (e.eventKind === "video_view") videoViews += e.count;
  }

  const blendedCpaCents =
    verifiedAdultSignups > 0 ? Math.round(spentCents / verifiedAdultSignups) : null;
  const cpaHistoryCents = computeCpaHistoryCents(
    nowIso,
    budgetEntries,
    attribution,
    blendedCpaCents,
  );

  return {
    generatedAt: nowIso,
    campaigns: {
      total: campaigns.length,
      active: campaigns.filter((c) => c.status === "active").length,
      billingArmedCount: campaigns.filter((c) => c.billingArmed).length,
      lockdownCount: campaigns.filter((c) => c.riskDial === "lockdown").length,
      slopCashEnabledCount: campaigns.filter((c) => c.slopCashEnabled).length,
    },
    budget: {
      monthlyBudgetCents,
      dailyCapCents,
      reservedCents,
      spentCents,
      dailySpentCents,
      remainingMonthlyCents: Math.max(0, monthlyBudgetCents - reservedCents - spentCents),
    },
    agents: {
      total: agents.length,
      healthy: agents.filter((a) => a.sessionHealthy && a.status !== "paused_stop").length,
      paused: agents.filter((a) => a.status === "paused_stop").length,
      rateLimited: agents.filter((a) => a.status === "rate_limited" || a.status === "cooldown").length,
      turnsUsedToday: agents.reduce((s, a) => s + a.turnsUsedToday, 0),
      dailyTurnCapTotal: agents.reduce((s, a) => s + a.dailyTurnCap, 0),
      byProvider,
    },
    devices: {
      total: devices.length,
      online: devices.filter((d) => d.status === "online" || d.status === "leased").length,
      leased: devices.filter((d) => d.status === "leased").length,
      needsTakeover: devices.filter((d) => d.status === "needs_takeover").length,
      actionsUsedToday: devices.reduce((s, d) => s + d.dailyActionsUsed, 0),
    },
    humans: {
      total: humans.length,
      stopped: humans.filter((h) => h.stopped).length,
      banned: humans.filter((h) => h.banned).length,
      verifiedAdults: humans.filter((h) => isAdultReading(h.lowestAge)).length,
    },
    tasks: {
      total: tasks.length,
      open: tasks.filter((t) => t.status !== "paid" && t.status !== "cancelled").length,
      proofVerified: tasks.filter((t) => t.proofVerified).length,
      paid: tasks.filter((t) => t.status === "paid").length,
      disputed: tasks.filter((t) => t.status === "disputed").length,
    },
    proofs: {
      total: proofs.length,
      pending: proofs.filter((p) => p.verdict === "pending").length,
      verified: proofs.filter((p) => p.verdict === "verified").length,
      rejected: proofs.filter((p) => p.verdict === "rejected").length,
    },
    outreach: {
      total: outreach.length,
      queued: outreach.filter((o) => o.status === "queued").length,
      sent: outreach.filter(
        (o) => o.status === "sent" || o.status === "delivered" || o.status === "replied",
      ).length,
      blockedStop: outreach.filter((o) => o.status === "blocked_stop").length,
      blockedPolicy: outreach.filter((o) => o.status === "blocked_policy").length,
    },
    attribution: {
      qrScans,
      siteVisits,
      signupsStarted,
      verifiedAdultSignups,
      videoViews,
      blendedCpaCents,
      cpaHistoryCents,
    },
    slopCashHooks: {
      total: hooks.length,
      disabledStubCount: hooks.filter((h) => h.hookState === "disabled_stub").length,
      settledCount: hooks.filter((h) => h.hookState === "settled_onchain").length,
    },
  };
}

function isPgUniqueViolation(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const code = (err as { code?: unknown }).code;
  return code === "23505";
}

export function normalizeMarketingPhoneE164(phone: string | null | undefined): string | null {
  if (typeof phone !== "string") return null;
  const trimmed = phone.trim();
  if (trimmed.length === 0 || trimmed.length > 40) return null;
  if (/[^0-9+().\-\s]/.test(trimmed)) return null;
  const hasPlus = trimmed.startsWith("+");
  const digits = trimmed.replace(/\D/g, "");
  if (hasPlus) {
    if (digits.length < 10 || digits.length > 15) return null;
    return `+${digits}`;
  }
  if (digits.length === 10 && /^[2-9]\d{2}[2-9]\d{6}$/.test(digits)) {
    return `+1${digits}`;
  }
  if (digits.length === 11 && digits.startsWith("1") && /^[2-9]\d{2}[2-9]\d{6}$/.test(digits.slice(1))) {
    return `+${digits}`;
  }
  return null;
}

export function computeMarketingPhoneHash(
  phoneOrE164: string,
  hashKey: string | undefined = process.env.PLATFORM_HASH_KEY,
): string | null {
  const key = hashKey?.trim();
  if (!key) return null;
  const normalized = normalizeMarketingPhoneE164(phoneOrE164);
  if (!normalized) return null;
  return createHmac("sha256", key).update(normalized).digest("hex");
}

function minorSuppressionPhoneHash(input: RecordContactSuppressionInput, hashKey?: string): string | null {
  return input.isMinor && input.minorPhoneE164
    ? computeMarketingPhoneHash(input.minorPhoneE164, hashKey)
    : null;
}

function resolveHumanPhoneHash(
  input: Pick<UpsertHumanInput, "phoneHash" | "phoneE164" | "handleOrEmailHmac">,
  hashKey?: string,
): string | null {
  const explicit = typeof input.phoneHash === "string" ? input.phoneHash.trim() : "";
  if (explicit.length > 0) return explicit;
  const effectiveKey = hashKey ?? process.env.PLATFORM_HASH_KEY;
  if (input.phoneE164) {
    const hashed = computeMarketingPhoneHash(input.phoneE164, effectiveKey);
    if (hashed) return hashed;
  }
  const fromContactKey = computeMarketingPhoneHash(input.handleOrEmailHmac, effectiveKey);
  if (fromContactKey) return fromContactKey;
  return null;
}

export async function isGloballySuppressedPhoneHash(
  sql: SQL,
  phoneHash: string | null | undefined,
): Promise<boolean> {
  const hash = typeof phoneHash === "string" ? phoneHash.trim() : "";
  if (!hash) return false;

  const fnCheck = firstRow(await sql`
    select exists (
      select 1
      from pg_proc p
      join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'platform'
        and p.proname = 'is_suppressed_phone_hash'
        and p.pronargs = 1
        and has_function_privilege(p.oid, 'EXECUTE')
    ) as has_fn, exists (
      select 1 from marketing.contact_suppression
      where contact_hash = ${hash} or worker_phone_hash = ${hash}
    ) as locally_stopped
  `);
  if (asBool(fnCheck?.locally_stopped)) return true;
  if (asBool(fnCheck?.has_fn)) {
    const res = firstRow(await sql`
      select platform.is_suppressed_phone_hash(${hash}) as suppressed
    `);
    if (asBool(res?.suppressed)) return true;
  }

  const fallback = firstRow(await sql`
    select (
      exists (
        select 1
        from marketing.humans
        where (phone_hash = ${hash} or platform_phone_hash = ${hash})
          and (stopped or banned)
      )
      or exists (
        select 1
        from marketing.contact_suppression
        where contact_hash = ${hash} or worker_phone_hash = ${hash}
      )
    ) as suppressed
  `);
  return asBool(fallback?.suppressed);
}

// ============================================================================
// MemoryMarketingStore
// ============================================================================

type StoredDeviceNode = DeviceNode & { dailyActionUtcDay: number };

export class MemoryMarketingStore implements MarketingStore {
  claimFiatPayout(): Promise<FiatPayoutState> {
    return Promise.resolve({ kind: "blocked", reason: "DURABLE_PAYOUT_STORE_REQUIRED" });
  }

  readPendingFiatPayout(): Promise<null> {
    return Promise.resolve(null);
  }

  finishFiatPayout(): Promise<FiatPayoutState> {
    return Promise.resolve({ kind: "blocked", reason: "DURABLE_PAYOUT_STORE_REQUIRED" });
  }
  readonly clock: Clock;
  private readonly idGen: () => string;
  private readonly hashKey?: string;
  private readonly externalSuppressedPhoneHashes = new Set<string>();
  private readonly isExternalPhoneHashSuppressed?: (phoneHash: string) => Promise<boolean> | boolean;

  private readonly campaigns = new Map<string, Campaign>();
  private readonly agents = new Map<string, MarketingAgent>();
  private readonly devices = new Map<string, StoredDeviceNode>();
  private readonly channels = new Map<string, ChannelAccount>();
  private readonly humans = new Map<string, HumanPartnerRecord>();
  private readonly humanPhoneHashes = new Map<string, string>();
  private readonly humanPlatformPhoneHashes = new Map<string, string>();
  private readonly tasks = new Map<string, MarketingTask>();
  private readonly proofs = new Map<string, ProofSubmission>();
  private readonly outreach = new Map<string, { message: OutreachMessage; hasSendReceipt: boolean }>();
  private readonly attribution = new Map<string, AttributionEvent>();
  private readonly attributionByDedupeKey = new Map<string, string>();
  private readonly budgetEntries = new Map<string, BudgetEntry>();
  private readonly budgetByKey = new Map<string, string>();
  private readonly campaignDailyResetAt = new Map<string, number>();
  private readonly slopCashHooks = new Map<string, SlopCashHook>();
  private readonly banditArms = new Map<string, BanditArm>();
  private readonly bdDeals = new Map<string, BdDealRecord>();
  private readonly qrBatches = new Map<string, QrBatch>();
  private readonly vipProspects = new Map<string, VipProspect>();
  private readonly videoAssets = new Map<string, VideoAssetRecord>();
  private readonly antifraudClaims = new Map<string, AntiFraudClaim>();
  private readonly llmTrajectories: LlmTrajectoryRecord[] = [];
  private readonly llmBudgetReservations = new Map<string, { day: string; tokens: number; costMicros: number }>();
  private readonly contactSuppressions = new Map<string, ContactSuppressionRecord>();
  private readonly minorWorkerPhonesByContact = new Map<string, string>();
  private readonly contactTouchpoints: ContactTouchpoint[] = [];
  private readonly cityPackOverrides = new Map<string, CityPackOverride>();
  private readonly discoveredLeads = new Map<string, PersistedDiscoveredLead>();
  private readonly desireLaneOverrides = new Map<string, DesireLaneOverrideRecord>();
  private readonly operatorAudit: OperatorAuditEntry[] = [];
  private readonly enrichmentCache = new Map<string, EnrichmentCacheEntry>();
  private readonly apolloCreditLedger: ApolloCreditLedgerEntry[] = [];
  private readonly apolloCreditByKey = new Map<string, ApolloCreditLedgerEntry>();
  private readonly apolloCreditHolds = new Map<string, { input: ApolloCreditHoldInput; createdAtMs: number }>();
  private readonly platformInteractions: PlatformInteractionRecord[] = [];
  private readonly intakeCandidates = new Map<string, IntakeCandidateRecord>();
  private readonly intakeByContactHash = new Map<string, string>();
  private readonly runtimeState = new Map<string, unknown>();
  private readonly analyticsRollups = new Map<string, AnalyticsRollupRecord>();
  private readonly trajectoryManifests = new Map<string, PersistedTrajectoryManifest>();
  private readonly adCampaigns = new Map<string, AdCampaignRecord>();
  private nextApolloCreditId = 1;

  constructor(
    opts: {
      clock?: Clock;
      idGen?: () => string;
      hashKey?: string;
      isExternalPhoneHashSuppressed?: (phoneHash: string) => Promise<boolean> | boolean;
    } = {},
  ) {
    this.clock = opts.clock ?? new RealClock();
    this.idGen = opts.idGen ?? defaultId;
    this.hashKey = opts.hashKey;
    this.isExternalPhoneHashSuppressed = opts.isExternalPhoneHashSuppressed;
  }

  suppressExternalPhoneHash(phoneHash: string): void {
    const trimmed = phoneHash.trim();
    if (trimmed) this.externalSuppressedPhoneHashes.add(trimmed);
  }

  close(): Promise<void> {
    return Promise.resolve();
  }

  getSql(): SQL | null {
    return null;
  }

  createCampaign(input: CreateCampaignInput): Promise<Campaign> {
    for (const c of this.campaigns.values()) {
      if (c.slug === input.slug) {
        return Promise.reject(new Error(`Campaign slug already exists: ${input.slug}`));
      }
    }
    const now = isoNow(this.clock);
    const campaign: Campaign = {
      id: input.id ?? this.idGen(),
      slug: input.slug,
      name: input.name,
      city: input.city ?? "nyc",
      appId: input.appId,
      desireLane: input.desireLane ?? null,
      riskZone: input.riskZone ?? "zone_2_amber",
      riskDial: input.riskDial ?? "conservative",
      monthlyBudgetCents: input.monthlyBudgetCents ?? DEFAULT_MONTHLY_BUDGET_CENTS,
      dailyCapCents: input.dailyCapCents ?? DEFAULT_DAILY_CAP_CENTS,
      maxTaskCents: input.maxTaskCents ?? DEFAULT_MAX_TASK_CENTS,
      reservedCents: 0,
      spentCents: 0,
      dailySpentCents: 0,
      billingArmed: input.billingArmed ?? false,
      slopCashEnabled: input.slopCashEnabled ?? false,
      status: input.status ?? "active",
      createdAt: now,
      updatedAt: now,
    };
    this.campaigns.set(campaign.id, campaign);
    return Promise.resolve({ ...campaign });
  }

  getCampaign(id: string): Promise<Campaign | null> {
    const c = this.campaigns.get(id);
    return Promise.resolve(c ? { ...c } : null);
  }

  getCampaignBySlug(slug: string): Promise<Campaign | null> {
    for (const c of this.campaigns.values()) {
      if (c.slug === slug) return Promise.resolve({ ...c });
    }
    return Promise.resolve(null);
  }

  listCampaigns(
    filter?: { city?: string; appId?: AppId; status?: Campaign["status"] } & PaginationFilter,
  ): Promise<Campaign[]> {
    const filtered = [...this.campaigns.values()]
      .filter((c) => !filter?.city || c.city === filter.city)
      .filter((c) => !filter?.appId || c.appId === filter.appId)
      .filter((c) => !filter?.status || c.status === filter.status)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map((c) => ({ ...c }));
    return Promise.resolve(paginateArray(filtered, filter));
  }

  updateCampaign(id: string, patch: UpdateCampaignInput): Promise<Campaign> {
    const existing = this.campaigns.get(id);
    if (!existing) return Promise.reject(new Error(`Campaign not found: ${id}`));
    const nextMonthly =
      patch.monthlyBudgetCents !== undefined ? patch.monthlyBudgetCents : existing.monthlyBudgetCents;
    const nextMaxTask =
      patch.maxTaskCents !== undefined
        ? patch.maxTaskCents
        : patch.perTaskCapCents !== undefined
          ? patch.perTaskCapCents
          : existing.maxTaskCents;
    if (existing.reservedCents + existing.spentCents > nextMonthly) {
      return Promise.reject(
        new PolicyViolationError(
          "BUDGET_CAP_EXCEEDED",
          "inv_budget_never_exceeded",
          "Cannot lower monthly budget below already reserved + spent amount.",
        ),
      );
    }
    // C-07: strict mutable allowlist — never overwrite spentCents, reservedCents, dailySpentCents, id, or slug.
    const next: Campaign = {
      ...existing,
      name: patch.name !== undefined ? patch.name : existing.name,
      city: patch.city !== undefined ? patch.city : existing.city,
      desireLane: patch.desireLane !== undefined ? patch.desireLane : (existing.desireLane ?? null),
      riskZone: patch.riskZone !== undefined ? patch.riskZone : existing.riskZone,
      riskDial: patch.riskDial !== undefined ? patch.riskDial : existing.riskDial,
      monthlyBudgetCents: nextMonthly,
      dailyCapCents: patch.dailyCapCents !== undefined ? patch.dailyCapCents : existing.dailyCapCents,
      maxTaskCents: nextMaxTask,
      billingArmed: patch.billingArmed !== undefined ? patch.billingArmed : existing.billingArmed,
      slopCashEnabled:
        patch.slopCashEnabled !== undefined ? patch.slopCashEnabled : existing.slopCashEnabled,
      status: patch.status !== undefined ? patch.status : existing.status,
      notes: patch.notes !== undefined ? patch.notes : (existing.notes ?? null),
      updatedAt: isoNow(this.clock),
    };
    this.campaigns.set(id, next);
    return Promise.resolve({ ...next });
  }

  setRiskDial(id: string, riskDial: RiskDial, billingArmed?: boolean): Promise<Campaign> {
    return this.updateCampaign(id, {
      riskDial,
      ...(billingArmed !== undefined ? { billingArmed } : {}),
    });
  }

  upsertAgent(input: UpsertAgentInput): Promise<MarketingAgent> {
    const now = isoNow(this.clock);
    let existing: MarketingAgent | undefined;
    if (input.id) existing = this.agents.get(input.id);
    if (!existing) {
      for (const a of this.agents.values()) {
        if (a.personaId === input.personaId) {
          existing = a;
          break;
        }
      }
    }
    const agent: MarketingAgent = {
      id: existing?.id ?? input.id ?? this.idGen(),
      personaId: input.personaId,
      displayName: input.displayName,
      appId: input.appId,
      provider: input.provider,
      failoverProvider:
        input.failoverProvider !== undefined
          ? input.failoverProvider
          : (existing?.failoverProvider ?? null),
      authMode: input.authMode ?? existing?.authMode ?? "cli",
      sessionRef: input.sessionRef ?? existing?.sessionRef ?? "",
      sessionHealthy: input.sessionHealthy ?? existing?.sessionHealthy ?? true,
      dailyTurnCap: input.dailyTurnCap ?? existing?.dailyTurnCap ?? DEFAULT_DAILY_TURN_CAP,
      turnsUsedToday: input.turnsUsedToday ?? existing?.turnsUsedToday ?? 0,
      cooldownUntil:
        input.cooldownUntil !== undefined
          ? input.cooldownUntil
          : (existing?.cooldownUntil ?? null),
      status: input.status ?? existing?.status ?? "idle",
      updatedAt: now,
    };
    this.agents.set(agent.id, agent);
    return Promise.resolve({ ...agent });
  }

  getAgent(id: string): Promise<MarketingAgent | null> {
    const a = this.agents.get(id);
    return Promise.resolve(a ? { ...a } : null);
  }

  getAgentByPersona(personaId: PersonaId): Promise<MarketingAgent | null> {
    for (const a of this.agents.values()) {
      if (a.personaId === personaId) return Promise.resolve({ ...a });
    }
    return Promise.resolve(null);
  }

  listAgents(filter?: PaginationFilter): Promise<MarketingAgent[]> {
    const list = [...this.agents.values()]
      .sort((a, b) => a.personaId.localeCompare(b.personaId))
      .map((a) => ({ ...a }));
    return Promise.resolve(paginateArray(list, filter));
  }

  updateAgent(
    id: string,
    patch: Partial<Omit<MarketingAgent, "id" | "personaId">>,
  ): Promise<MarketingAgent> {
    const existing = this.agents.get(id);
    if (!existing) return Promise.reject(new Error(`Agent not found: ${id}`));
    const next: MarketingAgent = {
      ...existing,
      ...(patch.displayName !== undefined ? { displayName: patch.displayName } : {}),
      ...(patch.appId !== undefined ? { appId: patch.appId } : {}),
      ...(patch.provider !== undefined ? { provider: patch.provider } : {}),
      ...(patch.failoverProvider !== undefined ? { failoverProvider: patch.failoverProvider } : {}),
      ...(patch.authMode !== undefined ? { authMode: patch.authMode } : {}),
      ...(patch.sessionRef !== undefined ? { sessionRef: patch.sessionRef } : {}),
      ...(patch.sessionHealthy !== undefined ? { sessionHealthy: patch.sessionHealthy } : {}),
      ...(patch.dailyTurnCap !== undefined ? { dailyTurnCap: patch.dailyTurnCap } : {}),
      ...(patch.turnsUsedToday !== undefined ? { turnsUsedToday: patch.turnsUsedToday } : {}),
      ...(patch.cooldownUntil !== undefined ? { cooldownUntil: patch.cooldownUntil } : {}),
      ...(patch.status !== undefined ? { status: patch.status } : {}),
      updatedAt: isoNow(this.clock),
    };
    this.agents.set(id, next);
    return Promise.resolve({ ...next });
  }

  async consumeAgentTurn(input: ConsumeAgentTurnInput): Promise<ConsumeAgentTurnResult> {
    const agent = this.agents.get(input.agentId);
    if (!agent) throw new Error(`Agent not found: ${input.agentId}`);
    const campaign = input.campaignId ? this.campaigns.get(input.campaignId) ?? null : null;
    const human = input.targetHumanId ? this.humans.get(input.targetHumanId) ?? null : null;
    const phoneHash = human ? this.humanPhoneHashes.get(human.id) ?? null : null;
    const phoneSuppressed = phoneHash ? await this.isPhoneHashSuppressed(phoneHash) : false;

    const targetStopped = Boolean(input.targetStopped || human?.stopped || human?.banned || phoneSuppressed);
    const lockdown = Boolean(input.lockdown || campaign?.riskDial === "lockdown");
    const decision = evaluateAgentTurnPolicy({
      agent,
      nowMs: this.clock.now(),
      targetStopped,
      lockdown,
    });

    if (!decision.allowed) {
      return { allowed: false, agent: { ...agent }, reason: decision.reason };
    }

    const updated: MarketingAgent = {
      ...agent,
      turnsUsedToday: agent.turnsUsedToday + 1,
      updatedAt: isoNow(this.clock),
    };
    this.agents.set(updated.id, updated);
    return { allowed: true, agent: { ...updated } };
  }

  recordAgentTurn(input: ConsumeAgentTurnInput): Promise<ConsumeAgentTurnResult> {
    return this.consumeAgentTurn(input);
  }

  private mapDevice(
    { dailyActionUtcDay, ...device }: StoredDeviceNode,
    currentDay = deviceActionUtcDay(this.clock.now()),
  ): DeviceNode {
    return {
      ...device,
      dailyActionsUsed: deviceActionsForDay(device.dailyActionsUsed, dailyActionUtcDay, currentDay),
    };
  }

  upsertDevice(input: UpsertDeviceInput): Promise<DeviceNode> {
    const nowMs = this.clock.now();
    const currentDay = deviceActionUtcDay(nowMs);
    let existing: StoredDeviceNode | undefined;
    if (input.id) existing = this.devices.get(input.id);
    if (!existing) {
      for (const d of this.devices.values()) {
        if (d.serialOrUdid === input.serialOrUdid || d.label === input.label) {
          existing = d;
          break;
        }
      }
    }
    const preserve = Boolean(input.preserveCounters && existing);
    const replaceActions = !preserve
      && input.dailyActionsUsed !== undefined
      && currentDay >= (existing?.dailyActionUtcDay ?? currentDay);
    const warmupDay = preserve
      ? existing!.warmupDay
      : (input.warmupDay ?? existing?.warmupDay ?? 1);
    const device: StoredDeviceNode = {
      id: existing?.id ?? input.id ?? this.idGen(),
      label: input.label,
      platform: input.platform,
      hostMachine: input.hostMachine ?? existing?.hostMachine ?? "local-macbook",
      serialOrUdid: input.serialOrUdid,
      assignedPersona: preserve
        ? existing!.assignedPersona
        : input.assignedPersona !== undefined
          ? input.assignedPersona
          : (existing?.assignedPersona ?? null),
      simCarrier: preserve
        ? existing!.simCarrier
        : input.simCarrier !== undefined
          ? input.simCarrier
          : (existing?.simCarrier ?? null),
      batteryPct: preserve
        ? existing!.batteryPct
        : (input.batteryPct ?? existing?.batteryPct ?? 60),
      tempC: preserve ? existing!.tempC : (input.tempC ?? existing?.tempC ?? 30),
      warmupDay,
      warmupStage: preserve
        ? existing!.warmupStage
        : (input.warmupStage ?? deriveWarmupStage(warmupDay)),
      dailyActionsUsed: (replaceActions ? input.dailyActionsUsed : existing?.dailyActionsUsed) ?? 0,
      dailyActionUtcDay: replaceActions ? currentDay : (existing?.dailyActionUtcDay ?? currentDay),
      dailyActionCap: preserve
        ? existing!.dailyActionCap
        : (input.dailyActionCap ?? warmupDailyCap(warmupDay)),
      leaseHolder: preserve
        ? existing!.leaseHolder
        : input.leaseHolder !== undefined
          ? input.leaseHolder
          : (existing?.leaseHolder ?? null),
      leaseExpiresAt: preserve
        ? existing!.leaseExpiresAt
        : input.leaseExpiresAt !== undefined
          ? input.leaseExpiresAt
          : (existing?.leaseExpiresAt ?? null),
      status: preserve
        ? existing!.status === "offline" && input.status === "online"
          ? "online"
          : existing!.status
        : (input.status ?? existing?.status ?? "online"),
      lastSeenAt: new Date(nowMs).toISOString(),
    };
    this.devices.set(device.id, device);
    return Promise.resolve(this.mapDevice(device, currentDay));
  }

  getDevice(id: string): Promise<DeviceNode | null> {
    const d = this.devices.get(id);
    return Promise.resolve(d ? this.mapDevice(d) : null);
  }

  listDevices(filter?: PaginationFilter): Promise<DeviceNode[]> {
    const currentDay = deviceActionUtcDay(this.clock.now());
    const list = [...this.devices.values()]
      .sort((a, b) => a.label.localeCompare(b.label))
      .map((d) => this.mapDevice(d, currentDay));
    return Promise.resolve(paginateArray(list, filter));
  }

  updateDeviceTelemetry(id: string, update: DeviceTelemetryUpdate): Promise<DeviceNode> {
    const existing = this.devices.get(id);
    if (!existing) return Promise.reject(new Error(`Device not found: ${id}`));
    const warmupDay = update.warmupDay ?? existing.warmupDay;
    const nowMs = this.clock.now();
    const hasActiveLease =
      existing.leaseHolder !== null &&
      (existing.leaseExpiresAt === null || Date.parse(existing.leaseExpiresAt) > nowMs);
    const requestedStatus = update.status ?? existing.status;
    const nextStatus =
      update.status === "offline" || update.status === "needs_takeover"
        ? update.status
        : deriveDeviceTelemetryStatus(
            requestedStatus !== "offline",
            update.batteryPct,
            update.tempC,
            requestedStatus,
            hasActiveLease,
          );
    const next: StoredDeviceNode = {
      ...existing,
      batteryPct: update.batteryPct,
      tempC: update.tempC,
      warmupDay,
      warmupStage: deriveWarmupStage(warmupDay),
      dailyActionCap: warmupDailyCap(warmupDay),
      status: nextStatus,
      lastSeenAt: isoNow(this.clock),
    };
    this.devices.set(id, next);
    return Promise.resolve(this.mapDevice(next, deviceActionUtcDay(nowMs)));
  }

  acquireDeviceLease(
    id: string,
    leaseHolder: string,
    ttlMs: number,
    opts: { lockdown?: boolean; targetStopped?: boolean } = {},
  ): Promise<DeviceNode> {
    const existing = this.devices.get(id);
    if (!existing) return Promise.reject(new Error(`Device not found: ${id}`));
    const nowMs = this.clock.now();
    const boundedTtlMs = ttlMs <= 0 ? 0 : Math.min(Math.max(1_000, Math.round(ttlMs)), deviceLeaseMaxSeconds * 1_000);
    const leaseSeconds = boundedTtlMs <= 0 ? 0 : Math.ceil(boundedTtlMs / 1_000);
    const decision = evaluateDeviceActionPolicy({
      device: this.mapDevice(existing, deviceActionUtcDay(nowMs)),
      leaseHolder,
      nowMs,
      lockdown: Boolean(opts.lockdown),
      targetStopped: Boolean(opts.targetStopped),
      leaseSeconds,
    });
    if (!decision.allowed) {
      return Promise.reject(
        new PolicyViolationError(
          "DEVICE_LEASE_DENIED",
          "inv_device_safety_envelope",
          `Cannot lease device ${existing.label}: ${decision.reason ?? "safety envelope check failed"}.`,
        ),
      );
    }

    const next: StoredDeviceNode = {
      ...existing,
      leaseHolder,
      leaseExpiresAt: new Date(nowMs + boundedTtlMs).toISOString(),
      status: "leased",
      lastSeenAt: isoNow(this.clock),
    };
    this.devices.set(id, next);
    return Promise.resolve(this.mapDevice(next, deviceActionUtcDay(nowMs)));
  }

  releaseDeviceLease(id: string, leaseHolder?: string): Promise<DeviceNode> {
    const existing = this.devices.get(id);
    if (!existing) return Promise.reject(new Error(`Device not found: ${id}`));
    if (leaseHolder && isDeviceLeaseHeldByOther(existing, leaseHolder, this.clock.now())) {
      return Promise.reject(
        new PolicyViolationError(
          "LEASE_OWNER_MISMATCH",
          "inv_device_safety_envelope",
          `Device ${existing.label} is leased by ${existing.leaseHolder}, not ${leaseHolder}.`,
        ),
      );
    }
    const next: StoredDeviceNode = {
      ...existing,
      leaseHolder: null,
      leaseExpiresAt: null,
      status: existing.status === "leased" ? "online" : existing.status,
      lastSeenAt: isoNow(this.clock),
    };
    this.devices.set(id, next);
    return Promise.resolve(this.mapDevice(next));
  }

  sweepExpiredDeviceLeases(): Promise<number> {
    const nowMs = this.clock.now();
    let count = 0;
    for (const [id, d] of this.devices) {
      if (d.leaseHolder && d.leaseExpiresAt && Date.parse(d.leaseExpiresAt) <= nowMs) {
        this.devices.set(id, {
          ...d,
          leaseHolder: null,
          leaseExpiresAt: null,
          status: d.status === "leased" ? "online" : d.status,
        });
        count += 1;
      }
    }
    return Promise.resolve(count);
  }

  async recordDeviceAction(input: RecordDeviceActionInput): Promise<DeviceActionReceipt> {
    const human = input.targetHumanId ? this.humans.get(input.targetHumanId) ?? null : null;
    const phoneHash = human ? this.humanPhoneHashes.get(human.id) ?? null : null;
    const phoneSuppressed = phoneHash ? await this.isPhoneHashSuppressed(phoneHash) : false;
    const storedDevice = this.devices.get(input.deviceId);
    if (!storedDevice) throw new Error(`Device not found: ${input.deviceId}`);
    const nowMs = this.clock.now();
    const currentDay = deviceActionUtcDay(nowMs);
    const device = this.mapDevice(storedDevice, currentDay);
    const targetStopped = Boolean(input.targetStopped || human?.stopped || human?.banned || phoneSuppressed);

    const measuredDevice = { ...device, ...input.telemetry };
    const decision = evaluateDeviceActionPolicy({
      device: measuredDevice,
      leaseHolder: input.leaseHolder,
      nowMs,
      lockdown: Boolean(input.lockdown),
      targetStopped,
      challengeDetected: input.challengeDetected,
    });

    if (!decision.allowed) {
      let current = storedDevice;
      if (input.challengeDetected && device.status !== "needs_takeover") {
        current = { ...storedDevice, status: "needs_takeover", lastSeenAt: new Date(nowMs).toISOString() };
        this.devices.set(device.id, current);
      }
      return Promise.resolve({
        allowed: false,
        device: this.mapDevice(current, currentDay),
        reason: decision.reason,
      });
    }

    const updated: StoredDeviceNode = {
      ...storedDevice,
      ...input.telemetry,
      dailyActionsUsed: device.dailyActionsUsed + 1,
      dailyActionUtcDay: Math.max(storedDevice.dailyActionUtcDay, currentDay),
      dailyActionCap: warmupDailyCap(device.warmupDay),
      lastSeenAt: new Date(nowMs).toISOString(),
    };
    this.devices.set(updated.id, updated);
    return Promise.resolve({ allowed: true, device: this.mapDevice(updated, currentDay) });
  }

  upsertChannelAccount(input: UpsertChannelAccountInput): Promise<ChannelAccount> {
    let existing: ChannelAccount | undefined;
    if (input.id) existing = this.channels.get(input.id);
    if (!existing) {
      for (const ch of this.channels.values()) {
        if (ch.channel === input.channel && ch.handle === input.handle) {
          existing = ch;
          break;
        }
      }
    }
    const account: ChannelAccount = {
      id: existing?.id ?? input.id ?? this.idGen(),
      agentId: input.agentId,
      deviceId: input.deviceId !== undefined ? input.deviceId : (existing?.deviceId ?? null),
      channel: input.channel,
      handle: input.handle,
      city: input.city ?? existing?.city ?? "nyc",
      warmupDay: input.warmupDay ?? existing?.warmupDay ?? 0,
      dailyOutreachCap:
        input.dailyOutreachCap ?? existing?.dailyOutreachCap ?? DEFAULT_DAILY_OUTREACH_CAP,
      sentToday: input.sentToday ?? existing?.sentToday ?? 0,
      status: input.status ?? existing?.status ?? "active",
      createdAt: existing?.createdAt ?? isoNow(this.clock),
    };
    this.channels.set(account.id, account);
    return Promise.resolve({ ...account });
  }

  getChannelAccount(id: string): Promise<ChannelAccount | null> {
    const ch = this.channels.get(id);
    return Promise.resolve(ch ? { ...ch } : null);
  }

  listChannelAccounts(
    filter?: { agentId?: string; channel?: OutreachChannel } & PaginationFilter,
  ): Promise<ChannelAccount[]> {
    const list = [...this.channels.values()]
      .filter((c) => !filter?.agentId || c.agentId === filter.agentId)
      .filter((c) => !filter?.channel || c.channel === filter.channel)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map((c) => ({ ...c }));
    return Promise.resolve(paginateArray(list, filter));
  }

  upsertHuman(input: UpsertHumanInput): Promise<HumanPartnerRecord> {
    let existing: HumanPartnerRecord | undefined;
    if (input.id) existing = this.humans.get(input.id);
    if (!existing) {
      for (const h of this.humans.values()) {
        if (h.handleOrEmailHmac === input.handleOrEmailHmac) {
          existing = h;
          break;
        }
      }
    }
    const lowestAge = minAgeReading(existing?.lowestAge, validPersistableAge(input.lowestAge));
    const stopped = input.unstop === true ? false : Boolean(existing?.stopped || input.stopped);
    const banned = Boolean(existing?.banned || input.banned);
    const w9Verified = input.w9Verified !== undefined ? Boolean(input.w9Verified) : Boolean(existing?.w9Verified);
    const w9VerifiedAt =
      input.w9VerifiedAt !== undefined
        ? input.w9VerifiedAt
        : w9Verified
          ? (existing?.w9VerifiedAt ?? isoNow(this.clock))
          : null;
    const human: HumanPartnerRecord = {
      id: existing?.id ?? input.id ?? this.idGen(),
      handleOrEmailHmac: input.handleOrEmailHmac,
      contactEmail:
        input.contactEmail !== undefined
          ? input.contactEmail
          : (existing?.contactEmail ?? null),
      displayLabel: input.displayLabel,
      channel: input.channel,
      role: input.role,
      city: input.city ?? existing?.city ?? "nyc",
      lowestAge,
      w9Verified,
      w9VerifiedAt,
      stopped,
      banned,
      stopReason:
        input.unstop === true
          ? null
          : input.stopReason !== undefined
            ? input.stopReason
            : (existing?.stopReason ?? null),
      dailySendsToday: input.dailySendsToday ?? existing?.dailySendsToday ?? 0,
      lastContactedAt:
        input.lastContactedAt !== undefined
          ? input.lastContactedAt
          : (existing?.lastContactedAt ?? null),
      createdAt: existing?.createdAt ?? isoNow(this.clock),
    };
    this.humans.set(human.id, human);
    const resolvedPhoneHash = resolveHumanPhoneHash(input, this.hashKey);
    const platformHash = input.phoneE164 ? platformPhoneHash(input.phoneE164, this.hashKey ?? process.env.PLATFORM_HASH_KEY) : null;
    if (platformHash) this.humanPlatformPhoneHashes.set(human.id, platformHash);
    else if (resolvedPhoneHash && resolvedPhoneHash !== this.humanPhoneHashes.get(human.id)) {
      this.humanPlatformPhoneHashes.delete(human.id);
    }
    if (resolvedPhoneHash) {
      this.humanPhoneHashes.set(human.id, resolvedPhoneHash);
    }
    return Promise.resolve({ ...human });
  }

  getHuman(id: string): Promise<HumanPartnerRecord | null> {
    const h = this.humans.get(id);
    return Promise.resolve(h ? { ...h } : null);
  }

  getHumanByHmac(handleOrEmailHmac: string): Promise<HumanPartnerRecord | null> {
    for (const h of this.humans.values()) {
      if (h.handleOrEmailHmac === handleOrEmailHmac) return Promise.resolve({ ...h });
    }
    return Promise.resolve(null);
  }

  getHumanPhoneHash(id: string): Promise<string | null> {
    return Promise.resolve(this.humanPhoneHashes.get(id) ?? null);
  }

  getHumanPlatformPhoneHash(id: string): Promise<string | null> {
    return Promise.resolve(this.humanPlatformPhoneHashes.get(id) ?? null);
  }

  listPlatformPhoneHashesForEmail(normalizedEmail: string): Promise<readonly string[]> {
    const hashes = new Set<string>();
    for (const human of this.humans.values()) {
      const hash = this.humanPlatformPhoneHashes.get(human.id);
      if (hash && human.contactEmail?.trim().toLowerCase() === normalizedEmail) hashes.add(hash);
    }
    return Promise.resolve([...hashes]);
  }

  hasKnownContactEmails(emails: readonly string[]): Promise<Set<string>> {
    const wanted = new Set(emails.map((e) => e.trim().toLowerCase()).filter(Boolean));
    const found = new Set<string>();
    if (wanted.size === 0) return Promise.resolve(found);
    for (const h of this.humans.values()) {
      const e = h.contactEmail?.trim().toLowerCase();
      if (e && wanted.has(e)) found.add(e);
    }
    for (const v of this.vipProspects.values()) {
      const e = v.contactEmail?.trim().toLowerCase();
      if (e && wanted.has(e)) found.add(e);
    }
    for (const d of this.bdDeals.values()) {
      const e = d.contactEmail?.trim().toLowerCase();
      if (e && wanted.has(e)) found.add(e);
    }
    return Promise.resolve(found);
  }

  async isPhoneHashSuppressed(phoneHash: string): Promise<boolean> {
    const hash = phoneHash.trim();
    if (!hash) return false;
    if (this.contactSuppressions.has(hash)) return true;
    if (this.externalSuppressedPhoneHashes.has(hash)) return true;
    for (const workerHash of this.minorWorkerPhonesByContact.values()) {
      if (workerHash === hash) return true;
    }
    if (this.isExternalPhoneHashSuppressed && (await this.isExternalPhoneHashSuppressed(hash))) {
      return true;
    }
    for (const [id, storedHash] of this.humanPhoneHashes.entries()) {
      if (storedHash !== hash) continue;
      const h = this.humans.get(id);
      if (h && (h.stopped || h.banned)) return true;
    }
    for (const [id, storedPlatformHash] of this.humanPlatformPhoneHashes.entries()) {
      if (storedPlatformHash !== hash) continue;
      const h = this.humans.get(id);
      if (h && (h.stopped || h.banned)) return true;
    }
    return false;
  }

  listHumans(
    filter?: { city?: string; role?: HumanRole; stopped?: boolean } & PaginationFilter,
  ): Promise<HumanPartner[]> {
    const list = [...this.humans.values()]
      .filter((h) => !filter?.city || h.city === filter.city)
      .filter((h) => !filter?.role || h.role === filter.role)
      .filter((h) => filter?.stopped === undefined || h.stopped === filter.stopped)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map((h) => ({ ...h }));
    return Promise.resolve(paginateArray(list, filter));
  }

  runContactStop<T>(run: (db?: SQL) => Promise<T>): Promise<T> {
    return run();
  }

  async markHumanStopped(id: string, reason: string) {
    const existing = this.humans.get(id);
    if (!existing) throw new Error(`Human not found: ${id}`);
    const next: HumanPartner = { ...existing, stopped: true, stopReason: reason };
    this.humans.set(id, next);
    const platformHash = this.humanPlatformPhoneHashes.get(id) ?? null;
    const keys = new Set([next.handleOrEmailHmac, this.humanPhoneHashes.get(id), platformHash]);
    for (const contactHash of keys) {
      if (contactHash) await this.recordContactSuppression({ contactHash, reason, sourceChannel: next.channel });
    }
    return { human: { ...next }, platformPhoneHash: platformHash };
  }

  markHumanBanned(id: string, reason: string): Promise<HumanPartner> {
    const existing = this.humans.get(id);
    if (!existing) return Promise.reject(new Error(`Human not found: ${id}`));
    const next: HumanPartner = { ...existing, banned: true, stopped: true, stopReason: reason };
    this.humans.set(id, next);
    return Promise.resolve({ ...next });
  }

  recordHumanAge(id: string, age: number): Promise<HumanPartnerRecord> {
    const existing = this.humans.get(id);
    if (!existing) return Promise.reject(new Error(`Human not found: ${id}`));
    const validAge = validPersistableAge(age);
    const next: HumanPartnerRecord = {
      ...existing,
      lowestAge: minAgeReading(existing.lowestAge, validAge),
    };
    this.humans.set(id, next);
    return Promise.resolve({ ...next });
  }

  markHumanW9Verified(id: string, verified: boolean, verifiedAt?: string | null): Promise<HumanPartnerRecord> {
    const existing = this.humans.get(id);
    if (!existing) return Promise.reject(new Error(`Human not found: ${id}`));
    const next: HumanPartnerRecord = {
      ...existing,
      w9Verified: Boolean(verified),
      w9VerifiedAt: verified ? (verifiedAt ?? isoNow(this.clock)) : null,
    };
    this.humans.set(id, next);
    return Promise.resolve({ ...next });
  }

  isHumanW9Verified(id: string): Promise<boolean> {
    return Promise.resolve(Boolean(this.humans.get(id)?.w9Verified));
  }

  private hasMinorWorkerDecision(human: HumanPartner | null): boolean {
    if (!human) return false;
    const phoneHash = this.humanPhoneHashes.get(human.id);
    const platformPhoneHash = this.humanPlatformPhoneHashes.get(human.id);
    const hashes = [...workerContactHashes(human, this.hashKey), phoneHash, platformPhoneHash];
    return hashes.some(hash => hash !== undefined && this.contactSuppressions.get(hash)?.isMinor === true)
      || (phoneHash !== undefined && Array.from(this.minorWorkerPhonesByContact.values()).includes(phoneHash));
  }

  createTask(input: CreateTaskInput): Promise<MarketingTask> {
    const campaign = this.campaigns.get(input.campaignId);
    if (!campaign) return Promise.reject(new Error(`Campaign not found: ${input.campaignId}`));
    const payoutRail: PayoutRail = input.payoutRail ?? (input.tier >= 3 ? "fiat_stripe" : "none");
    const status: TaskStatus = input.status ?? "drafted";
    const amountCents = input.amountCents ?? 0;

    if (payoutRail === "slop_cash") {
      if (!isOssDevBounty(input.taskKind === "oss_dev_bounty")) {
        return Promise.reject(
          new PolicyViolationError(
            "SLOP_CASH_OSS_ONLY",
            "inv_slop_cash_disabled",
            "slop_cash payout rail is restricted strictly to oss_dev_bounty tasks.",
          ),
        );
      }
      if (!campaign.slopCashEnabled || !input.slopCashEnvEnabled) {
        return Promise.reject(
          new PolicyViolationError(
            "SLOP_CASH_DISABLED",
            "inv_slop_cash_disabled",
            "Cannot create slop_cash task while slop.cash is disabled.",
          ),
        );
      }
    }

    const human = input.assigneeHumanId ? this.humans.get(input.assigneeHumanId) ?? null : null;
    const effectiveAge = minAgeReading(
      human?.lowestAge,
      validPersistableAge(input.assigneeAgeYears),
    );
    if (input.tier === 4 && HIRED_OR_LATER_STATUSES.has(status)) {
      if (!isAdultReading(effectiveAge) || this.hasMinorWorkerDecision(human)) {
        return Promise.reject(
          new PolicyViolationError(
            "UNDERAGE_OR_UNKNOWN_WORKER",
            "inv_adult_only_paid",
            "Tier 4 task requires a verified 18+ adult before hiring.",
          ),
        );
      }
    }
    if (status === "paid") {
      return Promise.reject(
        new PolicyViolationError(
          "DIRECT_PAID_FORBIDDEN",
          "inv_proof_required_before_payout",
          "Tasks cannot be created directly in paid state; use evaluateProof and markTaskPaid.",
        ),
      );
    }

    const task: MarketingTask = {
      id: input.id ?? this.idGen(),
      campaignId: input.campaignId,
      tier: input.tier,
      taskKind: input.taskKind,
      city: input.city ?? campaign.city,
      desireLane: input.desireLane ?? campaign.desireLane ?? null,
      title: input.title,
      briefText: input.briefText,
      vendorChannel: input.vendorChannel,
      assigneeHumanId: input.assigneeHumanId ?? null,
      assigneeAgeYears: effectiveAge,
      amountCents,
      qrBatchCode: input.qrBatchCode ?? null,
      dubShortUrl: input.dubShortUrl ?? null,
      payoutRail,
      proofVerified: false,
      status,
      createdAt: isoNow(this.clock),
      paidAt: null,
    };
    this.tasks.set(task.id, task);
    return Promise.resolve({ ...task });
  }

  getTask(id: string): Promise<MarketingTask | null> {
    const t = this.tasks.get(id);
    return Promise.resolve(t ? { ...t } : null);
  }

  listTasks(
    filter?: {
      campaignId?: string;
      status?: TaskStatus;
      taskKind?: TaskKind;
      city?: string;
    } & PaginationFilter,
  ): Promise<MarketingTask[]> {
    const list = [...this.tasks.values()]
      .filter((t) => !filter?.campaignId || t.campaignId === filter.campaignId)
      .filter((t) => !filter?.status || t.status === filter.status)
      .filter((t) => !filter?.taskKind || t.taskKind === filter.taskKind)
      .filter((t) => !filter?.city || t.city === filter.city)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map((t) => ({ ...t }));
    return Promise.resolve(paginateArray(list, filter));
  }

  updateTask(id: string, patch: UpdateTaskInput): Promise<MarketingTask> {
    const existing = this.tasks.get(id);
    if (!existing) return Promise.reject(new Error(`Task not found: ${id}`));
    if (patch.status === "paid") {
      return Promise.reject(
        new PolicyViolationError(
          "DIRECT_PAID_FORBIDDEN",
          "inv_proof_required_before_payout",
          "Use markTaskPaid to transition a task to paid.",
        ),
      );
    }
    const nextRail = patch.payoutRail ?? existing.payoutRail;
    if (nextRail === "slop_cash") {
      if (!isOssDevBounty(existing.taskKind === "oss_dev_bounty")) {
        return Promise.reject(
          new PolicyViolationError(
            "SLOP_CASH_OSS_ONLY",
            "inv_slop_cash_disabled",
            "slop_cash payout rail is restricted strictly to oss_dev_bounty tasks.",
          ),
        );
      }
      const campaign = this.campaigns.get(existing.campaignId);
      if (!campaign?.slopCashEnabled || !patch.slopCashEnvEnabled) {
        return Promise.reject(
          new PolicyViolationError(
            "SLOP_CASH_DISABLED",
            "inv_slop_cash_disabled",
            "Cannot set slop_cash payout rail while slop.cash is disabled.",
          ),
        );
      }
    }
    const humanId =
      patch.assigneeHumanId !== undefined ? patch.assigneeHumanId : existing.assigneeHumanId;
    const human = humanId ? this.humans.get(humanId) ?? null : null;
    const nextAge = minAgeReading(
      existing.assigneeAgeYears,
      human?.lowestAge,
      patch.assigneeAgeYears !== undefined ? validPersistableAge(patch.assigneeAgeYears) : null,
    );
    const nextStatus = patch.status ?? existing.status;
    if (existing.tier === 4 && HIRED_OR_LATER_STATUSES.has(nextStatus)) {
      if (!isAdultReading(nextAge) || this.hasMinorWorkerDecision(human)) {
        return Promise.reject(
          new PolicyViolationError(
            "UNDERAGE_OR_UNKNOWN_WORKER",
            "inv_adult_only_paid",
            "Cannot hire or advance Tier 4 task without verified adult age (18..120).",
          ),
        );
      }
    }
    const next: MarketingTask = {
      ...existing,
      title: patch.title ?? existing.title,
      briefText: patch.briefText ?? existing.briefText,
      assigneeHumanId: humanId,
      assigneeAgeYears: nextAge,
      amountCents: patch.amountCents ?? existing.amountCents,
      qrBatchCode: patch.qrBatchCode !== undefined ? patch.qrBatchCode : existing.qrBatchCode,
      dubShortUrl: patch.dubShortUrl !== undefined ? patch.dubShortUrl : existing.dubShortUrl,
      payoutRail: nextRail,
      proofVerified: patch.proofVerified ?? existing.proofVerified,
      status: nextStatus,
      paidAt: patch.paidAt !== undefined ? patch.paidAt : existing.paidAt,
    };
    this.tasks.set(id, next);
    return Promise.resolve({ ...next });
  }

  async markTaskPaid(
    taskId: string,
    opts: MarkTaskPaidOptions,
  ): Promise<{ task: MarketingTask; entry: BudgetEntry; campaign: Campaign }> {
    const task = this.tasks.get(taskId);
    if (!task) throw new Error(`Task not found: ${taskId}`);
    if (task.status === "paid") {
      throw new PolicyViolationError(
        "TASK_ALREADY_PAID",
        "inv_budget_never_exceeded",
        `Task ${task.id} is already paid.`,
      );
    }
    if (task.status === "cancelled") {
      throw new PolicyViolationError(
        "TASK_CANCELLED",
        "inv_budget_never_exceeded",
        `Task ${task.id} is cancelled and cannot be paid.`,
      );
    }
    const campaign = this.campaigns.get(task.campaignId);
    if (!campaign) throw new Error(`Campaign not found: ${task.campaignId}`);
    const human = task.assigneeHumanId ? this.humans.get(task.assigneeHumanId) ?? null : null;

    const proofs = [...this.proofs.values()]
      .filter((p) => p.taskId === taskId)
      .sort(sortProofsVerifiedFirst);
    if (task.tier === 4) assertNoMinorWorkerDecision(this.hasMinorWorkerDecision(human));
    assertProofAndAdultForPayoutPolicy(task, proofs[0] ?? null, human);
    if (opts.annualW9Recheck) {
      this.assertAnnualW9CapNow(task, human, opts.annualW9Recheck.hasW9);
    }

    const paidTask: MarketingTask = {
      ...task,
      status: "paid",
      paidAt: isoNow(this.clock),
    };
    this.tasks.set(taskId, paidTask);
    try {
      const { entry, campaign: updatedCampaign } = await this.authorizeSpend({
        campaignId: task.campaignId,
        taskId: task.id,
        adapterId: opts.adapterId,
        tier: task.tier,
        amountCents: task.amountCents,
        entryType: "commit",
        idempotencyKey: opts.idempotencyKey,
        externalRef: opts.externalRef ?? null,
        useSlopCash: task.payoutRail === "slop_cash",
        slopCashEnvEnabled: Boolean(opts.slopCashEnvEnabled),
        taskKind: task.taskKind,
        fromReserve: opts.fromReserve,
      });
      return { task: { ...paidTask }, entry, campaign: updatedCampaign };
    } catch (err) {
      this.tasks.set(taskId, task);
      throw err;
    }
  }

  createProof(input: CreateProofInput): Promise<ProofSubmission> {
    const task = this.tasks.get(input.taskId);
    if (!task) return Promise.reject(new Error(`Task not found: ${input.taskId}`));
    const proof: ProofSubmission = {
      id: input.id ?? this.idGen(),
      taskId: input.taskId,
      proofKind: input.proofKind,
      evidenceUrl: input.evidenceUrl ?? null,
      checkinMediaHashes: [...(input.checkinMediaHashes ?? [])],
      qrScansCount: input.qrScansCount ?? 0,
      verifiedSignupsCount: input.verifiedSignupsCount ?? 0,
      ftcDisclosed: input.ftcDisclosed ?? false,
      geoTimeValid: input.geoTimeValid ?? false,
      likenessReleaseOk: input.likenessReleaseOk ?? false,
      verdict: "pending",
      verifierNotes: input.verifierNotes ?? null,
      createdAt: isoNow(this.clock),
    };
    this.proofs.set(proof.id, proof);
    const canMarkSubmitted =
      task.status !== "paid" &&
      task.status !== "cancelled" &&
      task.status !== "proof_verified" &&
      task.status !== "payout_queued" &&
      (task.tier < 4 || isAdultReading(task.assigneeAgeYears));
    if (canMarkSubmitted) {
      this.tasks.set(task.id, { ...task, status: "proof_submitted" });
    }
    return Promise.resolve({ ...proof, checkinMediaHashes: [...proof.checkinMediaHashes] });
  }

  getProof(id: string): Promise<ProofSubmission | null> {
    const p = this.proofs.get(id);
    return Promise.resolve(p ? { ...p, checkinMediaHashes: [...p.checkinMediaHashes] } : null);
  }

  listProofs(
    filter?: { taskId?: string; verdict?: ProofVerdict } & PaginationFilter,
  ): Promise<ProofSubmission[]> {
    const list = [...this.proofs.values()]
      .filter((p) => !filter?.taskId || p.taskId === filter.taskId)
      .filter((p) => !filter?.verdict || p.verdict === filter.verdict)
      .sort(sortProofsVerifiedFirst)
      .map((p) => ({ ...p, checkinMediaHashes: [...p.checkinMediaHashes] }));
    return Promise.resolve(paginateArray(list, filter));
  }

  evaluateProof(proofId: string, opts: EvaluateProofOptions): Promise<EvaluateProofResult> {
    const proof = this.proofs.get(proofId);
    if (!proof) return Promise.reject(new Error(`Proof not found: ${proofId}`));
    const task = this.tasks.get(proof.taskId);
    if (!task) return Promise.reject(new Error(`Task not found: ${proof.taskId}`));
    const human = task.assigneeHumanId ? this.humans.get(task.assigneeHumanId) ?? null : null;

    const effectiveAge = task.tier === 4 && this.hasMinorWorkerDecision(human)
      ? null
      : minAgeReading(validPersistableAge(opts.workerAge), task.assigneeAgeYears, human?.lowestAge);
    const workerBanned = Boolean(opts.workerBanned || human?.banned);
    const decision = evaluateProofPolicy({
      proof,
      workerAge: effectiveAge,
      workerBanned,
      shiftDone: opts.shiftDone,
    });

    const updatedProof: ProofSubmission = {
      ...proof,
      verdict: decision.approved ? "verified" : "rejected",
      verifierNotes:
        opts.verifierNotes ??
        (decision.approved
          ? "Approved by proved marketingPolicy.canApproveCreatorProof"
          : `Rejected: ${decision.reason ?? "proof_rejected"}`),
    };
    this.proofs.set(proofId, updatedProof);

    const updatedAge = minAgeReading(
      task.assigneeAgeYears,
      validPersistableAge(opts.workerAge),
      human?.lowestAge,
    );
    const immutableTerminal = task.status === "paid" || task.status === "cancelled";
    const hasVerifiedProof =
      decision.approved ||
      (!workerBanned &&
        isAdultReading(effectiveAge) &&
        [...this.proofs.values()].some((p) => p.taskId === task.id && p.verdict === "verified"));
    const updatedTask: MarketingTask = immutableTerminal
      ? { ...task }
      : {
          ...task,
          assigneeAgeYears: updatedAge,
          proofVerified: hasVerifiedProof,
          status: hasVerifiedProof
            ? task.status === "payout_queued"
              ? "payout_queued"
              : "proof_verified"
            : "disputed",
        };
    this.tasks.set(task.id, updatedTask);

    return Promise.resolve({
      proof: { ...updatedProof, checkinMediaHashes: [...updatedProof.checkinMediaHashes] },
      task: { ...updatedTask },
      approved: decision.approved,
      ...(decision.reason ? { reason: decision.reason } : {}),
    });
  }

  async createOutreachMessage(input: CreateOutreachInput): Promise<OutreachMessage> {
    const campaign = this.campaigns.get(input.campaignId);
    if (!campaign) throw new Error(`Campaign not found: ${input.campaignId}`);
    const human = this.humans.get(input.humanId);
    if (!human) throw new Error(`Human not found: ${input.humanId}`);
    const account = input.channelAccountId ? this.channels.get(input.channelAccountId) ?? null : null;

    const phoneHash = input.phoneHash?.trim() || this.humanPhoneHashes.get(human.id) || null;
    const globallySuppressed = phoneHash ? await this.isPhoneHashSuppressed(phoneHash) : false;

    const sentToday = account ? account.sentToday : human.dailySendsToday;
    const dailyOutreachCap =
      input.dailyOutreachCap ?? account?.dailyOutreachCap ?? DEFAULT_DAILY_OUTREACH_CAP;
    const decision = evaluateOutreachPolicy({
      human: globallySuppressed ? { ...human, stopped: true } : human,
      lockdown: campaign.riskDial === "lockdown",
      leakCheckPass: input.leakCheckPass,
      sentToday,
      dailyOutreachCap,
    });

    const status: OutreachStatus = decision.allowed
      ? (input.desiredStatus ?? "queued")
      : (decision.blockedStatus ?? "blocked_policy");

    const now = isoNow(this.clock);
    const msg: OutreachMessage = {
      id: input.id ?? this.idGen(),
      campaignId: input.campaignId,
      agentId: input.agentId,
      humanId: input.humanId,
      channel: input.channel,
      direction: input.direction ?? "outbound",
      tier: input.tier,
      subject: input.subject ?? null,
      gmailRecipient: input.gmailRecipient ?? null,
      gmailOpeningAt: null,
      bodySummary: input.bodySummary,
      leakCheckPass: input.leakCheckPass,
      status,
      externalRef: input.externalRef ?? null,
      sentAt: status === "sent" || status === "delivered" ? now : null,
      createdAt: now,
    };
    const hasSendReceipt = status === "sent" || status === "delivered";
    this.outreach.set(msg.id, { message: msg, hasSendReceipt });
    trimMapFifo(this.outreach, MAX_MEMORY_APPEND_ITEMS);

    if (hasSendReceipt) {
      this.humans.set(human.id, {
        ...human,
        dailySendsToday: human.dailySendsToday + 1,
        lastContactedAt: now,
      });
      if (account) {
        this.channels.set(account.id, { ...account, sentToday: account.sentToday + 1 });
      }
    }

    return { ...msg };
  }

  getOutreachMessage(id: string): Promise<OutreachMessage | null> {
    const rec = this.outreach.get(id);
    return Promise.resolve(rec ? { ...rec.message } : null);
  }

  getOutreachMessageByExternalRef(externalRef: string): Promise<OutreachMessage | null> {
    const trimmed = externalRef.trim();
    if (!trimmed) return Promise.resolve(null);
    const candidates = new Set<string>([trimmed]);
    if (trimmed.startsWith("gmail:thread:")) {
      const bare = trimmed.slice("gmail:thread:".length).trim();
      if (bare) candidates.add(bare);
    } else {
      candidates.add(`gmail:thread:${trimmed}`);
    }
    let latest: OutreachMessage | null = null;
    for (const rec of this.outreach.values()) {
      const m = rec.message;
      if (!m.externalRef || !candidates.has(m.externalRef)) continue;
      if (!latest || m.createdAt.localeCompare(latest.createdAt) > 0) {
        latest = m;
      }
    }
    return Promise.resolve(latest ? { ...latest } : null);
  }

  transitionGmailDraft(
    id: string,
    from: GmailDraftStatus,
    to: GmailDraftStatus | "blocked_stop" | "blocked_policy",
    openingBefore?: Date,
  ): Promise<OutreachMessage | null> {
    const rec = this.outreach.get(id);
    const msg = rec?.message;
    if (!rec || !msg || msg.status !== from) return Promise.resolve(null);
    const recoveryElapsed = openingBefore
      ? Boolean(msg.gmailOpeningAt && Date.parse(msg.gmailOpeningAt) <= openingBefore.getTime())
      : true;
    if (to !== "blocked_stop" && to !== "blocked_policy") {
      if (
        !canTransitionGmailDraftStatus(from, to, {
          draftVerified: from === "gmail_opening" && to === "gmail_review",
          recoveryElapsed: from === "gmail_opening" && to === "gmail_pending" ? recoveryElapsed : false,
          partialDiscarded: from === "gmail_uncertain" && to === "gmail_pending",
        })
      ) {
        return Promise.resolve(null);
      }
    }
    if (openingBefore && !recoveryElapsed) {
      return Promise.resolve(null);
    }
    const updated: OutreachMessage = {
      ...msg,
      status: to,
      gmailOpeningAt: to === "gmail_opening" ? isoNow(this.clock) : null,
    };
    this.outreach.set(id, { ...rec, message: updated });
    return Promise.resolve({ ...updated });
  }

  async finishGmailDraft(
    id: string,
    outcome: "sent" | "discarded",
    expectedStatus: GmailDiscardStatus = "gmail_review",
    externalRef?: string | null,
  ): Promise<OutreachMessage | null> {
    const targetState = outcome === "discarded" ? "gmail_discarded" : "sent";
    if (
      !canTransitionGmailDraftStatus(expectedStatus, targetState, {
        partialDiscarded: outcome === "discarded" && expectedStatus === "gmail_uncertain",
        operatorConfirmedSend: outcome === "sent",
      })
    ) {
      return null;
    }
    const rec = this.outreach.get(id);
    const msg = rec?.message;
    if (!rec || !msg || msg.status !== expectedStatus) return null;
    if (outcome === "discarded") {
      const discarded = { ...msg, status: "gmail_discarded" } satisfies OutreachMessage;
      this.outreach.set(id, { ...rec, message: discarded });
      return { ...discarded };
    }
    if (msg.status !== "gmail_review") return null;
    const human = this.humans.get(msg.humanId);
    if (!human) throw new Error("Missing human for Gmail send confirmation");
    const campaign = this.campaigns.get(msg.campaignId);
    const phoneHash = this.humanPhoneHashes.get(human.id) ?? null;
    const phoneSuppressed = phoneHash ? await this.isPhoneHashSuppressed(phoneHash) : false;
    const hashSuppressed = this.contactSuppressions.has(human.handleOrEmailHmac);
    if (human.stopped || human.banned || phoneSuppressed || hashSuppressed) {
      const blocked: OutreachMessage = { ...msg, status: "blocked_stop" };
      this.outreach.set(id, { ...rec, message: blocked });
      return null;
    }
    if (campaign?.riskDial === "lockdown") {
      const blocked: OutreachMessage = { ...msg, status: "blocked_policy" };
      this.outreach.set(id, { ...rec, message: blocked });
      return null;
    }
    const now = isoNow(this.clock);
    this.appendContactTouchpoint({
      id: this.idGen(),
      contactHash: human.handleOrEmailHmac,
      campaignId: msg.campaignId,
      surface: "outreach",
      isCold: false,
      replied: false,
      touchedAt: now,
    });
    this.humans.set(human.id, {
      ...human,
      dailySendsToday: human.dailySendsToday + 1,
      lastContactedAt: now,
    });
    const resolvedRef = externalRef?.trim() || `gmail:operator-confirmed:${id}`;
    const sent = {
      ...msg,
      status: "sent",
      externalRef: resolvedRef,
      sentAt: now,
    } satisfies OutreachMessage;
    this.outreach.set(id, { message: sent, hasSendReceipt: true });
    return { ...sent };
  }

  listOutreachMessages(filter?: OutreachMessageFilter): Promise<OutreachMessage[]> {
    const list = [...this.outreach.values()]
      .map(record => record.message)
      .filter((m) => !filter?.campaignId || m.campaignId === filter.campaignId)
      .filter((m) => !filter?.humanId || m.humanId === filter.humanId)
      .filter((m) => !filter?.agentId || m.agentId === filter.agentId)
      .filter((m) => !filter?.status || m.status === filter.status)
      .filter((m) => !filter?.forAnalytics || !isUnsentGmailDraft(m))
      .sort((a, b) => filter?.forAnalytics
        ? outreachTelemetryTime(b).localeCompare(outreachTelemetryTime(a))
        : b.createdAt.localeCompare(a.createdAt))
      .map((m) => ({ ...m }));
    return Promise.resolve(paginateArray(list, filter));
  }

  async reserveOutreachSend(
    id: string,
    opts?: ReserveOutreachSendOptions,
  ): Promise<ReserveOutreachSendResult> {
    const initialRecord = this.outreach.get(id);
    if (!initialRecord) throw new Error(`Outreach message not found: ${id}`);
    const candidateIds = [
      ...new Set([initialRecord.message.humanId, ...(opts?.linkedHumanIds ?? [])]),
    ];
    const phoneSuppressedIds = new Set<string>();
    for (const hid of candidateIds) {
      const pHash = this.humanPhoneHashes.get(hid) ?? null;
      const platHash = this.humanPlatformPhoneHashes.get(hid) ?? null;
      if (
        (pHash && (await this.isPhoneHashSuppressed(pHash))) ||
        (platHash && (await this.isPhoneHashSuppressed(platHash)))
      ) {
        phoneSuppressedIds.add(hid);
      }
    }

    const record = this.outreach.get(id);
    if (!record) throw new Error(`Outreach message not found: ${id}`);
    const existing = record.message;
    assertDispatchStatusUpdate(existing, "sent");

    if (existing.status === "blocked_stop" || existing.status === "blocked_policy") {
      return {
        allowed: false,
        outreach: { ...existing },
        blockedStatus: existing.status,
        reason: existing.status,
      };
    }
    if (existing.status === "sent" || existing.status === "delivered") {
      return { allowed: true, outreach: { ...existing } };
    }
    if (existing.status === "queued" && existing.externalRef === OUTREACH_SEND_RESERVED_REF) {
      return { allowed: true, outreach: { ...existing } };
    }
    if (existing.status !== "queued") {
      return {
        allowed: false,
        outreach: { ...existing },
        blockedStatus: "blocked_policy",
        reason: `unexpected_outreach_status_${existing.status}`,
      };
    }

    const campaign = this.campaigns.get(existing.campaignId);
    const primaryHuman = this.humans.get(existing.humanId);
    if (!campaign || !primaryHuman) {
      throw new Error("Missing campaign or human for outreach send");
    }

    const lockIds = [...new Set([existing.humanId, ...(opts?.linkedHumanIds ?? [])])];
    let totalDailySendsToday = 0;
    let anyStopped = false;
    let anyBanned = false;
    for (const hid of lockIds) {
      const h = this.humans.get(hid);
      if (!h) continue;
      totalDailySendsToday += h.dailySendsToday;
      if (h.banned) anyBanned = true;
      if (
        h.stopped ||
        phoneSuppressedIds.has(h.id) ||
        this.contactSuppressions.has(h.handleOrEmailHmac)
      ) {
        anyStopped = true;
      }
    }

    const decision = evaluateOutreachPolicy({
      human: {
        stopped: anyStopped,
        banned: anyBanned,
        dailySendsToday: totalDailySendsToday,
      },
      lockdown: Boolean(opts?.lockdown || campaign.riskDial === "lockdown"),
      leakCheckPass: existing.leakCheckPass,
      sentToday: totalDailySendsToday,
      dailyOutreachCap: opts?.dailyOutreachCap ?? DEFAULT_DAILY_OUTREACH_CAP,
    });
    if (!decision.allowed) {
      const blockedStatus = decision.blockedStatus ?? "blocked_policy";
      const blocked: OutreachMessage = {
        ...existing,
        status: blockedStatus,
      };
      this.outreach.set(id, { ...record, message: blocked });
      return {
        allowed: false,
        outreach: { ...blocked },
        blockedStatus,
        reason: decision.reason,
      };
    }

    const now = isoNow(this.clock);
    this.humans.set(primaryHuman.id, {
      ...primaryHuman,
      dailySendsToday: primaryHuman.dailySendsToday + 1,
      lastContactedAt: now,
    });
    const reserved: OutreachMessage = {
      ...existing,
      externalRef: OUTREACH_SEND_RESERVED_REF,
    };
    this.outreach.set(id, { ...record, message: reserved });
    return { allowed: true, outreach: { ...reserved } };
  }

  async updateOutreachStatus(
    id: string,
    status: OutreachStatus,
    externalRef?: string | null,
    dailyOutreachCap?: number,
  ): Promise<OutreachMessage> {
    const record = this.outreach.get(id);
    if (!record) throw new Error(`Outreach message not found: ${id}`);
    const existing = record.message;
    assertDispatchStatusUpdate(existing, status);
    let sentAt = existing.sentAt ?? null;
    const wasReserved =
      existing.status === "queued" && existing.externalRef === OUTREACH_SEND_RESERVED_REF;

    const hasSendReceipt = status === "sent" || status === "delivered";
    const alreadySent = existing.status === "sent" || existing.status === "delivered";
    if (hasSendReceipt) {
      const campaign = this.campaigns.get(existing.campaignId);
      const human = this.humans.get(existing.humanId);
      if (!campaign || !human) {
        throw new Error("Missing campaign or human for outreach send");
      }
      const phoneHash = this.humanPhoneHashes.get(human.id) ?? null;
      const globallySuppressed = phoneHash ? await this.isPhoneHashSuppressed(phoneHash) : false;
      const latestHuman = this.humans.get(existing.humanId) ?? human;
      const priorSends = wasReserved
        ? Math.max(0, latestHuman.dailySendsToday - 1)
        : latestHuman.dailySendsToday;
      const decision = evaluateOutreachPolicy({
        human: {
          ...(globallySuppressed ? { ...latestHuman, stopped: true } : latestHuman),
          dailySendsToday: priorSends,
        },
        lockdown: campaign.riskDial === "lockdown",
        leakCheckPass: existing.leakCheckPass,
        sentToday: priorSends,
        dailyOutreachCap: dailyOutreachCap ?? DEFAULT_DAILY_OUTREACH_CAP,
      });
      if (!decision.allowed) {
        const blocked: OutreachMessage = {
          ...existing,
          status: decision.blockedStatus ?? "blocked_policy",
          externalRef: wasReserved ? (externalRef ?? null) : existing.externalRef,
        };
        this.outreach.set(id, { ...record, message: blocked });
        return { ...blocked };
      }
      sentAt = sentAt ?? isoNow(this.clock);
      if (!alreadySent) {
        this.humans.set(latestHuman.id, {
          ...latestHuman,
          dailySendsToday: wasReserved
            ? latestHuman.dailySendsToday
            : latestHuman.dailySendsToday + 1,
          lastContactedAt: sentAt,
        });
        for (const acc of this.channels.values()) {
          if (
            acc.agentId === existing.agentId &&
            acc.channel === existing.channel &&
            acc.status !== "disabled" &&
            acc.status !== "suspended"
          ) {
            this.channels.set(acc.id, { ...acc, sentToday: acc.sentToday + 1 });
            break;
          }
        }
      }
    } else if (wasReserved) {
      const latestHuman = this.humans.get(existing.humanId);
      if (latestHuman) {
        this.humans.set(latestHuman.id, {
          ...latestHuman,
          dailySendsToday: Math.max(0, latestHuman.dailySendsToday - 1),
        });
      }
    }

    const updated: OutreachMessage = {
      ...existing,
      status,
      sentAt,
      externalRef:
        externalRef !== undefined
          ? externalRef
          : wasReserved
            ? null
            : existing.externalRef,
    };
    this.outreach.set(id, { message: updated, hasSendReceipt: record.hasSendReceipt || hasSendReceipt });
    return { ...updated };
  }

  recordAttributionEvent(input: CreateAttributionEventInput): Promise<RecordedAttributionEvent> {
    const campaign = this.campaigns.get(input.campaignId);
    if (!campaign) return Promise.reject(new Error(`Campaign not found: ${input.campaignId}`));
    const dedupeKey = input.dedupeKey?.trim() || null;
    if (dedupeKey) {
      const existingId = this.attributionByDedupeKey.get(dedupeKey);
      const existing = existingId ? this.attribution.get(existingId) : undefined;
      if (existing) {
        return Promise.resolve({
          ...existing,
          metadata: { ...existing.metadata },
          replayed: true,
          banditApplied: true,
        });
      }
    }
    const now = isoNow(this.clock);
    const count = input.count ?? 1;
    const event: AttributionEvent = {
      id: input.id ?? this.idGen(),
      campaignId: input.campaignId,
      taskId: input.taskId ?? null,
      armId: input.armId ?? null,
      desireLane: input.desireLane ?? campaign.desireLane ?? null,
      qrBatchCode: input.qrBatchCode ?? null,
      eventKind: input.eventKind,
      city: input.city ?? campaign.city,
      appId: input.appId,
      count,
      metadata: { ...(input.metadata ?? {}) },
      createdAt: now,
    };
    this.attribution.set(event.id, event);
    if (dedupeKey) {
      this.attributionByDedupeKey.set(dedupeKey, event.id);
    }
    trimMapFifo(this.attribution, MAX_MEMORY_APPEND_ITEMS);
    let banditApplied = false;
    if (input.armId && VERIFIED_OUTCOME_EVENT_KINDS.has(input.eventKind)) {
      const arm = this.banditArms.get(input.armId);
      if (arm) {
        this.banditArms.set(arm.id, {
          ...arm,
          signups:
            input.eventKind === "signup_verified_adult" ? arm.signups + count : arm.signups,
          verifiedOutcomes: (arm.verifiedOutcomes ?? 0) + count,
          updatedAt: now,
        });
        banditApplied = true;
      }
    }
    return Promise.resolve({
      ...event,
      metadata: { ...event.metadata },
      replayed: false,
      banditApplied,
    });
  }

  listAttributionEvents(
    filter?: {
      campaignId?: string;
      taskId?: string;
      qrBatchCode?: string;
      appId?: BrandAppId;
    } & PaginationFilter,
  ): Promise<AttributionEvent[]> {
    const list = [...this.attribution.values()]
      .filter((e) => !filter?.campaignId || e.campaignId === filter.campaignId)
      .filter((e) => !filter?.taskId || e.taskId === filter.taskId)
      .filter((e) => !filter?.qrBatchCode || e.qrBatchCode === filter.qrBatchCode)
      .filter((e) => !filter?.appId || e.appId === filter.appId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map((e) => ({ ...e, metadata: { ...e.metadata } }));
    return Promise.resolve(paginateArray(list, filter));
  }

  authorizeSpend(input: AuthorizeSpendInput): Promise<AuthorizeSpendResult> {
    if (input.adjustsEntryId !== undefined) {
      return Promise.reject(new PolicyViolationError(
        "DURABLE_BUDGET_STORE_REQUIRED", "inv_budget_never_exceeded", "Budget attribution requires the durable store.",
      ));
    }
    const existingId = this.budgetByKey.get(input.idempotencyKey);
    if (existingId) {
      const entry = this.budgetEntries.get(existingId)!;
      if (
        entry.campaignId !== input.campaignId ||
        (entry.taskId ?? null) !== (input.taskId ?? null) ||
        entry.amountCents !== input.amountCents ||
        entry.entryType !== input.entryType
      ) {
        return Promise.reject(
          new PolicyViolationError(
            "IDEMPOTENCY_KEY_CONFLICT",
            "inv_budget_never_exceeded",
            `Idempotency key '${input.idempotencyKey}' already used for a different spend payload.`,
          ),
        );
      }
      const campaign = this.campaigns.get(entry.campaignId)!;
      return Promise.resolve({ entry: { ...entry }, campaign: { ...campaign }, replayed: true });
    }

    const campaign = this.campaigns.get(input.campaignId);
    if (!campaign) return Promise.reject(new Error(`Campaign not found: ${input.campaignId}`));
    if (input.taskId) {
      const task = this.tasks.get(input.taskId);
      if (task && task.campaignId !== input.campaignId) {
        return Promise.reject(
          new PolicyViolationError(
            "TASK_CAMPAIGN_MISMATCH",
            "inv_budget_never_exceeded",
            "Task belongs to another campaign.",
          ),
        );
      }
    }

    const useSlopCash = Boolean(input.useSlopCash || input.adapterId === "slop_cash");
    const taskKind =
      input.taskKind ?? (input.taskId ? this.tasks.get(input.taskId)?.taskKind : undefined);
    const fromReserve = input.entryType === "commit" && Boolean(input.fromReserve);
    if (fromReserve && campaign.reservedCents < input.amountCents) {
      return Promise.reject(
        new PolicyViolationError(
          "INSUFFICIENT_RESERVE",
          "inv_budget_never_exceeded",
          "Insufficient unallocated reserve.",
        ),
      );
    }

    const dayStartMs = Date.parse(utcDayStartIso(this.clock));
    const resetAtMs = this.campaignDailyResetAt.get(campaign.id) ?? 0;
    const sinceMs = Math.max(dayStartMs, resetAtMs);
    let computedDailySpent = 0;
    for (const entry of this.budgetEntries.values()) {
      if (entry.campaignId !== campaign.id) continue;
      const entryMs = Date.parse(entry.createdAt);
      if (!Number.isFinite(entryMs) || entryMs < sinceMs) continue;
      if (entry.entryType === "reserve" || (entry.entryType === "commit" && !entry.fromReserve)) {
        computedDailySpent += entry.amountCents;
      } else if (entry.entryType === "release" || entry.entryType === "refund") {
        computedDailySpent = Math.max(0, computedDailySpent - entry.amountCents);
      }
    }
    const effectiveCampaign: Campaign = {
      ...campaign,
      dailySpentCents: Math.max(0, computedDailySpent),
    };

    try {
      if (input.entryType === "reserve" || input.entryType === "commit") {
        assertSpendAuth({
          campaign: {
            ...effectiveCampaign,
            billingArmed: effectiveCampaign.billingArmed || Boolean(input.allowUnarmedMockTwin),
          },
          tier: input.tier,
          amountCents: input.amountCents,
          useSlopCash,
          slopCashEnvEnabled: Boolean(input.slopCashEnvEnabled),
          taskKind,
          fromReserve,
        });
      } else if (!Number.isSafeInteger(input.amountCents) || input.amountCents <= 0) {
        throw new PolicyViolationError(
          "INVALID_AMOUNT",
          "inv_budget_never_exceeded",
          "Budget ledger entries require a positive integer amountCents.",
        );
      }
    } catch (err) {
      return Promise.reject(err instanceof Error ? err : new Error(String(err)));
    }

    const now = isoNow(this.clock);
    const nextCampaign: Campaign = { ...effectiveCampaign, updatedAt: now };
    if (input.entryType === "reserve") {
      nextCampaign.reservedCents += input.amountCents;
      nextCampaign.dailySpentCents += input.amountCents;
    } else if (input.entryType === "commit") {
      if (fromReserve) {
        nextCampaign.reservedCents -= input.amountCents;
      } else {
        nextCampaign.dailySpentCents += input.amountCents;
      }
      nextCampaign.spentCents += input.amountCents;
    } else if (input.entryType === "release") {
      nextCampaign.reservedCents = Math.max(0, nextCampaign.reservedCents - input.amountCents);
      nextCampaign.dailySpentCents = Math.max(0, nextCampaign.dailySpentCents - input.amountCents);
    } else if (input.entryType === "refund") {
      nextCampaign.spentCents = Math.max(0, nextCampaign.spentCents - input.amountCents);
      nextCampaign.dailySpentCents = Math.max(0, nextCampaign.dailySpentCents - input.amountCents);
    }

    const entry: BudgetEntry = {
      id: this.idGen(),
      campaignId: input.campaignId,
      taskId: input.taskId ?? null,
      adapterId: input.adapterId,
      tier: input.tier,
      amountCents: input.amountCents,
      entryType: input.entryType,
      fromReserve,
      idempotencyKey: input.idempotencyKey,
      externalRef: input.externalRef ?? null,
      createdAt: now,
    };
    this.budgetEntries.set(entry.id, entry);
    this.budgetByKey.set(entry.idempotencyKey, entry.id);
    this.campaigns.set(nextCampaign.id, nextCampaign);

    return Promise.resolve({ entry: { ...entry }, campaign: { ...nextCampaign }, replayed: false });
  }

  listBudgetEntries(
    filter?: {
      campaignId?: string;
      taskId?: string;
      entryType?: BudgetEntryType;
    } & PaginationFilter,
  ): Promise<BudgetEntry[]> {
    const list = [...this.budgetEntries.values()]
      .filter((e) => !filter?.campaignId || e.campaignId === filter.campaignId)
      .filter((e) => !filter?.taskId || e.taskId === filter.taskId)
      .filter((e) => !filter?.entryType || e.entryType === filter.entryType)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map((e) => ({ ...e }));
    return Promise.resolve(paginateArray(list, filter));
  }

  listBudgetLedger(
    filter?: {
      campaignId?: string;
      taskId?: string;
      entryType?: BudgetEntryType;
    } & PaginationFilter,
  ): Promise<BudgetEntry[]> {
    return this.listBudgetEntries(filter);
  }

  upsertSlopCashHook(input: UpsertSlopCashHookInput): Promise<SlopCashHook> {
    const enabled = Boolean(input.enabled);
    const hookState: SlopCashHookState = enabled
      ? (input.hookState ?? "ready_for_sync")
      : "disabled_stub";
    let existing: SlopCashHook | undefined;
    for (const h of this.slopCashHooks.values()) {
      if (h.taskId === input.taskId) {
        existing = h;
        break;
      }
    }
    const hook: SlopCashHook = {
      id: existing?.id ?? input.id ?? this.idGen(),
      taskId: input.taskId,
      repoSlug: input.repoSlug ?? existing?.repoSlug ?? DEFAULT_SLOP_CASH_REPO,
      issueNumber:
        input.issueNumber !== undefined ? input.issueNumber : (existing?.issueNumber ?? null),
      vaultChain: input.vaultChain ?? existing?.vaultChain ?? DEFAULT_SLOP_CASH_CHAIN,
      estimatedUsdcCents: input.estimatedUsdcCents,
      hookState,
      externalTxHash: enabled
        ? input.externalTxHash !== undefined
          ? input.externalTxHash
          : (existing?.externalTxHash ?? null)
        : null,
      createdAt: existing?.createdAt ?? isoNow(this.clock),
    };
    this.slopCashHooks.set(hook.id, hook);
    return Promise.resolve({ ...hook });
  }

  getSlopCashHookByTask(taskId: string): Promise<SlopCashHook | null> {
    for (const h of this.slopCashHooks.values()) {
      if (h.taskId === taskId) return Promise.resolve({ ...h });
    }
    return Promise.resolve(null);
  }

  listSlopCashHooks(filter?: PaginationFilter): Promise<SlopCashHook[]> {
    const list = [...this.slopCashHooks.values()]
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map((h) => ({ ...h }));
    return Promise.resolve(paginateArray(list, filter));
  }

  // ---- Pass-2 CRUD (Memory) ----

  upsertBanditArm(input: UpsertBanditArmInput): Promise<BanditArm> {
    if (!this.campaigns.has(input.campaignId)) {
      return Promise.reject(new Error(`Campaign not found: ${input.campaignId}`));
    }
    let existing: BanditArm | undefined;
    if (input.id) existing = this.banditArms.get(input.id);
    if (!existing) {
      for (const arm of this.banditArms.values()) {
        if (arm.campaignId === input.campaignId && arm.armKey === input.armKey) {
          existing = arm;
          break;
        }
      }
    }
    const arm: BanditArm = {
      id: existing?.id ?? input.id ?? this.idGen(),
      campaignId: input.campaignId,
      armKey: input.armKey,
      label: input.label,
      track: input.track,
      desireLane:
        input.desireLane !== undefined ? input.desireLane : (existing?.desireLane ?? null),
      alpha: input.alpha ?? existing?.alpha ?? 1,
      beta: input.beta ?? existing?.beta ?? 1,
      weight: input.weight ?? existing?.weight ?? 0,
      spendCents: input.spendCents ?? existing?.spendCents ?? 0,
      signups: input.signups ?? existing?.signups ?? 0,
      verifiedOutcomes: input.verifiedOutcomes ?? existing?.verifiedOutcomes ?? 0,
      stopEvents: input.stopEvents ?? existing?.stopEvents ?? 0,
      totalContacts: input.totalContacts ?? existing?.totalContacts ?? 0,
      status: input.status ?? existing?.status ?? "active",
      updatedAt: isoNow(this.clock),
    };
    this.banditArms.set(arm.id, arm);
    return Promise.resolve({ ...arm });
  }

  getBanditArm(id: string): Promise<BanditArm | null> {
    const arm = this.banditArms.get(id);
    return Promise.resolve(arm ? { ...arm } : null);
  }

  listBanditArms(
    filter?: string | ({ campaignId?: string; status?: BanditArmStatus } & PaginationFilter),
  ): Promise<BanditArm[]> {
    const normalized = typeof filter === "string" ? { campaignId: filter } : filter;
    const list = [...this.banditArms.values()]
      .filter((a) => !normalized?.campaignId || a.campaignId === normalized.campaignId)
      .filter((a) => !normalized?.status || a.status === normalized.status)
      .sort((a, b) => b.weight - a.weight || a.armKey.localeCompare(b.armKey))
      .map((a) => ({ ...a }));
    return Promise.resolve(paginateArray(list, normalized));
  }

  updateBanditArm(id: string, patch: UpdateBanditArmInput): Promise<BanditArm> {
    const existing = this.banditArms.get(id);
    if (!existing) return Promise.reject(new Error(`Bandit arm not found: ${id}`));
    const next: BanditArm = {
      ...existing,
      label: patch.label ?? existing.label,
      desireLane:
        patch.desireLane !== undefined ? patch.desireLane : (existing.desireLane ?? null),
      alpha: patch.alpha ?? existing.alpha,
      beta: patch.beta ?? existing.beta,
      weight: patch.weight ?? existing.weight,
      spendCents: patch.spendCents ?? existing.spendCents,
      signups: patch.signups ?? existing.signups,
      verifiedOutcomes: patch.verifiedOutcomes ?? existing.verifiedOutcomes ?? 0,
      stopEvents: patch.stopEvents ?? existing.stopEvents,
      totalContacts: patch.totalContacts ?? existing.totalContacts,
      status: patch.status ?? existing.status,
      updatedAt: isoNow(this.clock),
    };
    this.banditArms.set(id, next);
    return Promise.resolve({ ...next });
  }

  createBdDeal(input: CreateBdDealInput): Promise<BdDealRecord> {
    const campaign = this.campaigns.get(input.campaignId);
    if (!campaign) return Promise.reject(new Error(`Campaign not found: ${input.campaignId}`));
    const now = isoNow(this.clock);
    const deal: BdDealRecord = {
      id: input.id ?? this.idGen(),
      campaignId: input.campaignId,
      city: input.city ?? campaign.city,
      desireLane: input.desireLane ?? campaign.desireLane ?? null,
      venueName: input.venueName,
      vertical: input.vertical,
      contactEmail: input.contactEmail ?? null,
      businessPhone: input.businessPhone ?? null,
      stage: input.stage ?? "prospect",
      offeredCents: input.offeredCents ?? 0,
      phoneCallbackVerified: input.phoneCallbackVerified ?? false,
      contractHash: input.contractHash ?? null,
      qrBatchId: input.qrBatchId ?? null,
      notes: input.notes ?? null,
      auditDueAt: input.auditDueAt ?? null,
      createdAt: now,
      updatedAt: now,
    };
    this.bdDeals.set(deal.id, deal);
    return Promise.resolve({ ...deal });
  }

  getBdDeal(id: string): Promise<BdDealRecord | null> {
    const d = this.bdDeals.get(id);
    return Promise.resolve(d ? { ...d } : null);
  }

  listBdDeals(
    filter?: { campaignId?: string; city?: string; stage?: BdDealStage } & PaginationFilter,
  ): Promise<BdDealRecord[]> {
    const list = [...this.bdDeals.values()]
      .filter((d) => !filter?.campaignId || d.campaignId === filter.campaignId)
      .filter((d) => !filter?.city || d.city === filter.city)
      .filter((d) => !filter?.stage || d.stage === filter.stage)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .map((d) => ({ ...d }));
    return Promise.resolve(paginateArray(list, filter));
  }

  updateBdDeal(id: string, patch: UpdateBdDealInput): Promise<BdDealRecord> {
    const existing = this.bdDeals.get(id);
    if (!existing) return Promise.reject(new Error(`BD deal not found: ${id}`));
    const next: BdDealRecord = {
      ...existing,
      desireLane:
        patch.desireLane !== undefined ? patch.desireLane : (existing.desireLane ?? null),
      venueName: patch.venueName ?? existing.venueName,
      vertical: patch.vertical ?? existing.vertical,
      contactEmail: patch.contactEmail !== undefined ? patch.contactEmail : existing.contactEmail,
      businessPhone:
        patch.businessPhone !== undefined ? patch.businessPhone : existing.businessPhone,
      stage: patch.stage ?? existing.stage,
      offeredCents: patch.offeredCents ?? existing.offeredCents,
      phoneCallbackVerified: patch.phoneCallbackVerified ?? existing.phoneCallbackVerified,
      contractHash: patch.contractHash !== undefined ? patch.contractHash : existing.contractHash,
      qrBatchId: patch.qrBatchId !== undefined ? patch.qrBatchId : existing.qrBatchId,
      notes: patch.notes !== undefined ? patch.notes : existing.notes,
      auditDueAt: patch.auditDueAt !== undefined ? patch.auditDueAt : (existing.auditDueAt ?? null),
      updatedAt: isoNow(this.clock),
    };
    this.bdDeals.set(id, next);
    return Promise.resolve({ ...next });
  }

  listDueBdAudits(
    nowIso?: string,
    filter?: { campaignId?: string; city?: string } & PaginationFilter,
  ): Promise<BdDealRecord[]> {
    const cutoffMs = Date.parse(nowIso ?? isoNow(this.clock));
    const list = [...this.bdDeals.values()]
      .filter((d) => d.stage === "kit_shipped" || d.stage === "live")
      .filter((d) => !filter?.campaignId || d.campaignId === filter.campaignId)
      .filter((d) => !filter?.city || d.city === filter.city)
      .filter((d) => {
        if (!d.auditDueAt) return false;
        const dueMs = Date.parse(d.auditDueAt);
        return Number.isFinite(dueMs) && dueMs <= cutoffMs;
      })
      .sort((a, b) => (a.auditDueAt ?? "").localeCompare(b.auditDueAt ?? ""))
      .map((d) => ({ ...d }));
    return Promise.resolve(paginateArray(list, filter));
  }

  createQrBatch(input: CreateQrBatchInput): Promise<QrBatch> {
    const campaign = this.campaigns.get(input.campaignId);
    if (!campaign) return Promise.reject(new Error(`Campaign not found: ${input.campaignId}`));
    for (const q of this.qrBatches.values()) {
      if (q.batchCode === input.batchCode) {
        return Promise.reject(new Error(`QR batch code already exists: ${input.batchCode}`));
      }
    }
    const batch: QrBatch = {
      id: input.id ?? this.idGen(),
      campaignId: input.campaignId,
      city: input.city ?? campaign.city,
      batchCode: input.batchCode,
      destinationUrl: input.destinationUrl,
      dubLinkId: input.dubLinkId ?? null,
      printQty: input.printQty ?? 0,
      assignedToType: input.assignedToType ?? null,
      assignedToId: input.assignedToId ?? null,
      scans: input.scans ?? 0,
      verifiedSignups: input.verifiedSignups ?? 0,
      createdAt: isoNow(this.clock),
    };
    this.qrBatches.set(batch.id, batch);
    return Promise.resolve({ ...batch });
  }

  getQrBatch(id: string): Promise<QrBatch | null> {
    const q = this.qrBatches.get(id);
    return Promise.resolve(q ? { ...q } : null);
  }

  getQrBatchByCode(batchCode: string): Promise<QrBatch | null> {
    const normalized = batchCode.trim().toLowerCase();
    for (const q of this.qrBatches.values()) {
      if (q.batchCode.trim().toLowerCase() === normalized) return Promise.resolve({ ...q });
    }
    return Promise.resolve(null);
  }

  listQrBatches(
    filter?: {
      campaignId?: string;
      city?: string;
      assignedToType?: QrBatchAssigneeType;
    } & PaginationFilter,
  ): Promise<QrBatch[]> {
    const list = [...this.qrBatches.values()]
      .filter((q) => !filter?.campaignId || q.campaignId === filter.campaignId)
      .filter((q) => !filter?.city || q.city === filter.city)
      .filter((q) => !filter?.assignedToType || q.assignedToType === filter.assignedToType)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map((q) => ({ ...q }));
    return Promise.resolve(paginateArray(list, filter));
  }

  updateQrBatch(id: string, patch: UpdateQrBatchInput): Promise<QrBatch> {
    const existing = this.qrBatches.get(id);
    if (!existing) return Promise.reject(new Error(`QR batch not found: ${id}`));
    const next: QrBatch = {
      ...existing,
      destinationUrl: patch.destinationUrl ?? existing.destinationUrl,
      dubLinkId: patch.dubLinkId !== undefined ? patch.dubLinkId : existing.dubLinkId,
      printQty: patch.printQty ?? existing.printQty,
      assignedToType:
        patch.assignedToType !== undefined ? patch.assignedToType : existing.assignedToType,
      assignedToId: patch.assignedToId !== undefined ? patch.assignedToId : existing.assignedToId,
      scans: patch.scans ?? existing.scans,
      verifiedSignups: patch.verifiedSignups ?? existing.verifiedSignups,
    };
    this.qrBatches.set(id, next);
    return Promise.resolve({ ...next });
  }

  createVipProspect(input: CreateVipProspectInput): Promise<VipProspect> {
    const campaign = this.campaigns.get(input.campaignId);
    if (!campaign) return Promise.reject(new Error(`Campaign not found: ${input.campaignId}`));
    const now = isoNow(this.clock);
    const prospect: VipProspect = {
      id: input.id ?? this.idGen(),
      campaignId: input.campaignId,
      city: input.city ?? campaign.city,
      desireLane: input.desireLane ?? campaign.desireLane ?? null,
      name: input.name,
      archetype: input.archetype,
      organization: input.organization ?? null,
      publicSource: input.publicSource,
      sourceUrl: input.sourceUrl ?? null,
      prestigeScore: input.prestigeScore ?? 0,
      contactEmail: input.contactEmail ?? null,
      inviteDraft: input.inviteDraft ?? null,
      status: input.status ?? "discovered",
      createdAt: now,
      updatedAt: now,
    };
    this.vipProspects.set(prospect.id, prospect);
    return Promise.resolve({ ...prospect });
  }

  getVipProspect(id: string): Promise<VipProspect | null> {
    const v = this.vipProspects.get(id);
    return Promise.resolve(v ? { ...v } : null);
  }

  listVipProspects(
    filter?: {
      campaignId?: string;
      city?: string;
      archetype?: string;
      status?: VipProspectStatus;
    } & PaginationFilter,
  ): Promise<VipProspect[]> {
    const list = [...this.vipProspects.values()]
      .filter((v) => !filter?.campaignId || v.campaignId === filter.campaignId)
      .filter((v) => !filter?.city || v.city === filter.city)
      .filter((v) => !filter?.archetype || v.archetype === filter.archetype)
      .filter((v) => !filter?.status || v.status === filter.status)
      .sort((a, b) => b.prestigeScore - a.prestigeScore || b.updatedAt.localeCompare(a.updatedAt))
      .map((v) => ({ ...v }));
    return Promise.resolve(paginateArray(list, filter));
  }

  updateVipProspect(id: string, patch: UpdateVipProspectInput): Promise<VipProspect> {
    const existing = this.vipProspects.get(id);
    if (!existing) return Promise.reject(new Error(`VIP prospect not found: ${id}`));
    const next: VipProspect = {
      ...existing,
      name: patch.name !== undefined ? patch.name : existing.name,
      desireLane:
        patch.desireLane !== undefined ? patch.desireLane : (existing.desireLane ?? null),
      archetype: patch.archetype ?? existing.archetype,
      organization: patch.organization !== undefined ? patch.organization : existing.organization,
      sourceUrl: patch.sourceUrl !== undefined ? patch.sourceUrl : existing.sourceUrl,
      prestigeScore: patch.prestigeScore ?? existing.prestigeScore,
      contactEmail: patch.contactEmail !== undefined ? patch.contactEmail : existing.contactEmail,
      inviteDraft: patch.inviteDraft !== undefined ? patch.inviteDraft : existing.inviteDraft,
      status: patch.status ?? existing.status,
      updatedAt: isoNow(this.clock),
    };
    this.vipProspects.set(id, next);
    return Promise.resolve({ ...next });
  }

  createVideoAsset(input: CreateVideoAssetInput): Promise<VideoAssetRecord> {
    const campaign = this.campaigns.get(input.campaignId);
    if (!campaign) {
      return Promise.reject(new Error(`Campaign not found: ${input.campaignId}`));
    }
    const now = isoNow(this.clock);
    const asset: VideoAssetRecord = {
      id: input.id ?? this.idGen(),
      campaignId: input.campaignId,
      agentId: input.agentId ?? null,
      desireLane: input.desireLane ?? campaign.desireLane ?? null,
      title: input.title,
      hook: input.hook,
      script: input.script,
      stage: input.stage ?? "trend",
      videoUrl: input.videoUrl ?? null,
      platform: input.platform ?? null,
      views: input.views ?? 0,
      retention3sPct: input.retention3sPct ?? 0,
      signups: input.signups ?? 0,
      ftcDisclosed: input.ftcDisclosed ?? false,
      sponsored: input.sponsored ?? true,
      createdAt: now,
      updatedAt: now,
    };
    this.videoAssets.set(asset.id, asset);
    return Promise.resolve({ ...asset });
  }

  getVideoAsset(id: string): Promise<VideoAssetRecord | null> {
    const v = this.videoAssets.get(id);
    return Promise.resolve(v ? { ...v } : null);
  }

  listVideoAssets(
    filter?: { campaignId?: string; agentId?: string; stage?: VideoAssetStage } & PaginationFilter,
  ): Promise<VideoAssetRecord[]> {
    const list = [...this.videoAssets.values()]
      .filter((v) => !filter?.campaignId || v.campaignId === filter.campaignId)
      .filter((v) => !filter?.agentId || v.agentId === filter.agentId)
      .filter((v) => !filter?.stage || v.stage === filter.stage)
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .map((v) => ({ ...v }));
    return Promise.resolve(paginateArray(list, filter));
  }

  updateVideoAsset(id: string, patch: UpdateVideoAssetInput): Promise<VideoAssetRecord> {
    const existing = this.videoAssets.get(id);
    if (!existing) return Promise.reject(new Error(`Video asset not found: ${id}`));
    const next: VideoAssetRecord = {
      ...existing,
      agentId: patch.agentId !== undefined ? patch.agentId : existing.agentId,
      desireLane:
        patch.desireLane !== undefined ? patch.desireLane : (existing.desireLane ?? null),
      title: patch.title ?? existing.title,
      hook: patch.hook ?? existing.hook,
      script: patch.script ?? existing.script,
      stage: patch.stage ?? existing.stage,
      videoUrl: patch.videoUrl !== undefined ? patch.videoUrl : existing.videoUrl,
      platform: patch.platform !== undefined ? patch.platform : existing.platform,
      views: patch.views ?? existing.views,
      retention3sPct: patch.retention3sPct ?? existing.retention3sPct,
      signups: patch.signups ?? existing.signups,
      ftcDisclosed: patch.ftcDisclosed ?? existing.ftcDisclosed,
      sponsored: patch.sponsored !== undefined ? patch.sponsored : (existing.sponsored ?? true),
      updatedAt: isoNow(this.clock),
    };
    this.videoAssets.set(id, next);
    return Promise.resolve({ ...next });
  }

  createAntiFraudClaim(input: CreateAntiFraudClaimInput): Promise<AntiFraudClaim> {
    if (!this.campaigns.has(input.campaignId)) {
      return Promise.reject(new Error(`Campaign not found: ${input.campaignId}`));
    }
    const claim: AntiFraudClaim = {
      id: input.id ?? this.idGen(),
      campaignId: input.campaignId,
      personKey: input.personKey,
      workerId: input.workerId ?? null,
      taskId: input.taskId ?? null,
      phoneLineType: input.phoneLineType ?? "unknown",
      mediaHash: input.mediaHash ?? null,
      clusterId: input.clusterId ?? null,
      vestingTier: input.vestingTier ?? 1,
      amountCents: input.amountCents,
      status: input.status ?? "vesting",
      reason: input.reason ?? null,
      createdAt: isoNow(this.clock),
    };
    this.antifraudClaims.set(claim.id, claim);
    return Promise.resolve({ ...claim });
  }

  getAntiFraudClaim(id: string): Promise<AntiFraudClaim | null> {
    const c = this.antifraudClaims.get(id);
    return Promise.resolve(c ? { ...c } : null);
  }

  listAntiFraudClaims(
    filter?: {
      campaignId?: string;
      personKey?: string;
      workerId?: string;
      status?: AntiFraudClaimStatus;
    } & PaginationFilter,
  ): Promise<AntiFraudClaim[]> {
    const list = [...this.antifraudClaims.values()]
      .filter((c) => !filter?.campaignId || c.campaignId === filter.campaignId)
      .filter((c) => !filter?.personKey || c.personKey === filter.personKey)
      .filter((c) => !filter?.workerId || c.workerId === filter.workerId)
      .filter((c) => !filter?.status || c.status === filter.status)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map((c) => ({ ...c }));
    return Promise.resolve(paginateArray(list, filter));
  }

  updateAntiFraudClaim(id: string, patch: UpdateAntiFraudClaimInput): Promise<AntiFraudClaim> {
    const existing = this.antifraudClaims.get(id);
    if (!existing) return Promise.reject(new Error(`Anti-fraud claim not found: ${id}`));
    const next: AntiFraudClaim = {
      ...existing,
      clusterId: patch.clusterId !== undefined ? patch.clusterId : existing.clusterId,
      vestingTier: patch.vestingTier ?? existing.vestingTier,
      amountCents: patch.amountCents ?? existing.amountCents,
      status: patch.status ?? existing.status,
      reason: patch.reason !== undefined ? patch.reason : existing.reason,
    };
    this.antifraudClaims.set(id, next);
    return Promise.resolve({ ...next });
  }

  private annualPaidCentsNow(workerId: string, year: number): number {
    const startMs = Date.UTC(year, 0, 1);
    const endMs = Date.UTC(year + 1, 0, 1);
    let total = 0;
    for (const t of this.tasks.values()) {
      if (t.assigneeHumanId === workerId && t.status === "paid" && t.paidAt) {
        const ms = Date.parse(t.paidAt);
        if (ms >= startMs && ms < endMs) total += t.amountCents;
      }
    }
    for (const c of this.antifraudClaims.values()) {
      if (c.workerId === workerId && c.status === "approved" && !c.taskId) {
        const ms = Date.parse(c.createdAt);
        if (ms >= startMs && ms < endMs) total += c.amountCents;
      }
    }
    return total;
  }

  private annualApprovedClaimsCentsNow(workerId: string, year: number): number {
    const startMs = Date.UTC(year, 0, 1);
    const endMs = Date.UTC(year + 1, 0, 1);
    let total = 0;
    for (const c of this.antifraudClaims.values()) {
      if (c.workerId === workerId && c.status === "approved") {
        const ms = Date.parse(c.createdAt);
        if (ms >= startMs && ms < endMs) total += Math.max(0, c.amountCents);
      }
    }
    return total;
  }

  private assertAnnualW9CapNow(task: MarketingTask, human: HumanPartnerRecord | null, hasW9: boolean): void {
    if (!human) return;
    if (hasW9 || human.w9Verified) return;
    const year = new Date(this.clock.now()).getUTCFullYear();
    const annual = Math.max(
      this.annualPaidCentsNow(human.id, year),
      this.annualApprovedClaimsCentsNow(human.id, year),
    );
    if (annual + task.amountCents > w9AnnualThresholdCents) {
      throw new PolicyViolationError(
        "W9_REQUIRED",
        "inv_antifraud_caps_respected",
        `Worker ${human.id} annual paid ${annual}c plus ${task.amountCents}c exceeds the W-9 threshold ${w9AnnualThresholdCents}c without a verified W-9.`,
      );
    }
  }

  getAnnualWorkerPaidCents(workerId: string, year: number): Promise<number> {
    return Promise.resolve(this.annualPaidCentsNow(workerId, year));
  }

  getLifetimePersonBonusCents(personKey: string): Promise<number> {
    let total = 0;
    for (const c of this.antifraudClaims.values()) {
      if (c.personKey === personKey && (c.status === "approved" || c.status === "vesting")) {
        total += c.amountCents;
      }
    }
    return Promise.resolve(total);
  }

  hasMediaHash(mediaHash: string, excludeTaskId?: string): Promise<boolean> {
    const target = mediaHash.trim();
    if (!target) return Promise.resolve(false);
    for (const c of this.antifraudClaims.values()) {
      if (c.mediaHash === target && (!excludeTaskId || c.taskId !== excludeTaskId)) {
        return Promise.resolve(true);
      }
    }
    for (const p of this.proofs.values()) {
      if (
        p.checkinMediaHashes.includes(target) &&
        (!excludeTaskId || p.taskId !== excludeTaskId)
      ) {
        return Promise.resolve(true);
      }
    }
    return Promise.resolve(false);
  }

  resetDailyCounters(): Promise<void> {
    const nowMs = this.clock.now();
    const now = new Date(nowMs).toISOString();
    for (const [id, c] of this.campaigns) {
      this.campaignDailyResetAt.set(id, nowMs);
      this.campaigns.set(id, { ...c, dailySpentCents: 0, updatedAt: now });
    }
    for (const [id, a] of this.agents) {
      const clearRateLimit = a.status === "rate_limited" || a.status === "cooldown";
      this.agents.set(id, {
        ...a,
        turnsUsedToday: 0,
        status: clearRateLimit ? "idle" : a.status,
        cooldownUntil: clearRateLimit ? null : a.cooldownUntil,
        updatedAt: now,
      });
    }
    for (const [id, ch] of this.channels) {
      this.channels.set(id, { ...ch, sentToday: 0 });
    }
    for (const [id, h] of this.humans) {
      this.humans.set(id, { ...h, dailySendsToday: 0 });
    }
    return Promise.resolve();
  }

  getOverview(campaignId?: string): Promise<MarketingOverview> {
    const nowMs = this.clock.now();
    const currentDay = deviceActionUtcDay(nowMs);
    const campaigns = campaignId
      ? [...this.campaigns.values()].filter((c) => c.id === campaignId)
      : [...this.campaigns.values()];
    const campaignIds = new Set(campaigns.map((c) => c.id));
    const tasks = campaignId
      ? [...this.tasks.values()].filter((t) => campaignIds.has(t.campaignId))
      : [...this.tasks.values()];
    const taskIds = new Set(tasks.map((t) => t.id));
    const proofs = campaignId
      ? [...this.proofs.values()].filter((p) => taskIds.has(p.taskId))
      : [...this.proofs.values()];
    const messages = [...this.outreach.values()].map(record => record.message);
    const outreach = campaignId ? messages.filter((o) => campaignIds.has(o.campaignId)) : messages;
    const attribution = campaignId
      ? [...this.attribution.values()].filter((a) => campaignIds.has(a.campaignId))
      : [...this.attribution.values()];
    const hooks = campaignId
      ? [...this.slopCashHooks.values()].filter((h) => taskIds.has(h.taskId))
      : [...this.slopCashHooks.values()];
    const budgetEntries = campaignId
      ? [...this.budgetEntries.values()].filter((b) => campaignIds.has(b.campaignId))
      : [...this.budgetEntries.values()];

    return Promise.resolve(
      buildOverview(
        new Date(nowMs).toISOString(),
        campaigns,
        [...this.agents.values()],
        [...this.devices.values()].map((device) => this.mapDevice(device, currentDay)),
        [...this.humans.values()],
        tasks,
        proofs,
        outreach,
        attribution,
        hooks,
        budgetEntries,
      ),
    );
  }

  // ---- Pass-3 Contract 4 (Memory) ----

  reserveLlmTurn(agentId: string, budget: LlmTurnEstimate): Promise<ReserveLlmTurnResult> {
    const nowMs = this.clock.now();
    const admittedAt = new Date(nowMs).toISOString();
    const day = admittedAt.slice(0, 10);
    let { totalTokens: tokensUsedToday, costMicros: costMicrosToday } = this.dailyLlmUsage({ dayIso: day });
    for (const [id, pending] of this.llmBudgetReservations) {
      if (pending.day < day) this.llmBudgetReservations.delete(id);
      if (pending.day !== day) continue;
      tokensUsedToday += pending.tokens;
      costMicrosToday += pending.costMicros;
    }
    const decision = evaluateLlmBudget({ ...budget, tokensUsedToday, costMicrosToday });
    if (!decision.allowed) return Promise.resolve({ kind: "budget_blocked", reason: decision.reason ?? "llm_budget_exceeded" });
    const existing = this.agents.get(agentId);
    if (!existing) return Promise.reject(new Error(`Agent not found: ${agentId}`));
    const dayRolled = existing.updatedAt.slice(0, 10) < day;
    const updatedAt = existing.updatedAt > admittedAt ? existing.updatedAt : admittedAt;
    const candidate: MarketingAgent = dayRolled
      ? {
          ...existing,
          turnsUsedToday: 0,
          status:
            existing.status === "rate_limited" || existing.status === "cooldown"
              ? "idle"
              : existing.status,
          cooldownUntil:
            existing.status === "rate_limited" || existing.status === "cooldown"
              ? null
              : existing.cooldownUntil,
        }
      : existing;

    const turnPolicy = evaluateAgentTurnPolicy({
      agent: candidate,
      nowMs,
      targetStopped: false,
      lockdown: false,
    });
    if (!turnPolicy.allowed) {
      if (dayRolled) this.agents.set(agentId, { ...candidate, updatedAt });
      return Promise.resolve({ kind: "agent_blocked", agent: { ...candidate }, reason: turnPolicy.reason });
    }
    const updated: MarketingAgent = {
      ...candidate,
      turnsUsedToday: candidate.turnsUsedToday + 1,
      updatedAt,
    };
    this.agents.set(agentId, updated);
    const id = this.idGen();
    this.llmBudgetReservations.set(id, { day, tokens: budget.estimatedTokens, costMicros: budget.estimatedCostMicros });
    return Promise.resolve({ kind: "reserved", agent: { ...updated }, reservation: { id, admittedAt } });
  }

  recordLlmTrajectory(input: RecordLlmTrajectoryInput, reservation?: LlmBudgetReservation): Promise<LlmTrajectoryRecord> {
    const normalized = normalizeTrajectoryStatus(input.status);
    const record: LlmTrajectoryRecord = {
      id: reservation?.id ?? input.id ?? this.idGen(),
      agentId: input.agentId ?? null,
      campaignId: input.campaignId ?? null,
      provider: input.provider,
      model: input.model,
      promptHash: input.promptHash,
      inputTokens: Math.max(0, Math.round(input.inputTokens)),
      outputTokens: Math.max(0, Math.round(input.outputTokens)),
      cached: Boolean(input.cached || normalized.cached),
      costMicros: Math.max(0, Math.round(input.costMicros)),
      latencyMs: Math.max(0, Math.round(input.latencyMs ?? 0)),
      status: normalized.status,
      failoverChain: input.failoverChain ?? null,
      leakBlocked: Boolean(input.leakBlocked || normalized.status === "leak_blocked"),
      createdAt: reservation?.admittedAt ?? isoNow(this.clock),
    };
    this.llmTrajectories.push(record);
    if (reservation) this.llmBudgetReservations.delete(reservation.id);
    if (this.llmTrajectories.length > MAX_MEMORY_APPEND_ITEMS) {
      this.llmTrajectories.splice(0, this.llmTrajectories.length - MAX_MEMORY_APPEND_ITEMS);
    }
    return Promise.resolve({ ...record });
  }

  listLlmTrajectories(filter?: {
    agentId?: string;
    campaignId?: string;
    limit?: number;
    offset?: number;
  }): Promise<LlmTrajectoryRecord[]> {
    const filtered = this.llmTrajectories
      .filter((t) => !filter?.agentId || t.agentId === filter.agentId)
      .filter((t) => !filter?.campaignId || t.campaignId === filter.campaignId)
      .slice()
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map((t) => ({ ...t }));
    return Promise.resolve(paginateArray(filtered, filter));
  }

  getDailyLlmUsage(filter?: { agentId?: string; campaignId?: string; dayIso?: string }): Promise<DailyLlmUsage> {
    return Promise.resolve(this.dailyLlmUsage(filter));
  }

  private dailyLlmUsage(filter?: {
    agentId?: string;
    campaignId?: string;
    dayIso?: string;
  }): DailyLlmUsage {
    const day = (filter?.dayIso ?? isoNow(this.clock)).slice(0, 10);
    let calls = 0;
    let cachedCalls = 0;
    let inputTokens = 0;
    let outputTokens = 0;
    let costMicros = 0;
    let leakBlockedCalls = 0;
    let budgetBlockedCalls = 0;
    for (const t of this.llmTrajectories) {
      if (t.createdAt.slice(0, 10) !== day) continue;
      if (filter?.agentId && t.agentId !== filter.agentId) continue;
      if (filter?.campaignId && t.campaignId !== filter.campaignId) continue;
      calls += 1;
      if (t.cached) cachedCalls += 1;
      inputTokens += t.inputTokens;
      outputTokens += t.outputTokens;
      costMicros += t.costMicros;
      if (t.leakBlocked || t.status === "leak_blocked") leakBlockedCalls += 1;
      if (t.status === "budget_blocked") budgetBlockedCalls += 1;
    }
    return {
      day,
      calls,
      cachedCalls,
      inputTokens,
      outputTokens,
      totalTokens: inputTokens + outputTokens,
      costMicros,
      leakBlockedCalls,
      budgetBlockedCalls,
    };
  }

  isContactSuppressed(contactHash: string): Promise<ContactSuppressionRecord | null> {
    const found = this.contactSuppressions.get(contactHash);
    return Promise.resolve(found ? { ...found } : null);
  }

  listContactSuppressions(
    limit = DEFAULT_LIST_LIMIT,
    offset = 0,
  ): Promise<ContactSuppressionRecord[]> {
    const { limit: safeLimit, offset: safeOffset } = normalizePagination({ limit, offset });
    return Promise.resolve(
      [...this.contactSuppressions.values()]
        .sort((a, b) => b.suppressedAt.localeCompare(a.suppressedAt))
        .slice(safeOffset, safeOffset + safeLimit)
        .map((r) => ({ ...r })),
    );
  }

  recordContactSuppression(input: RecordContactSuppressionInput): Promise<ContactSuppressionRecord> {
    const existing = this.contactSuppressions.get(input.contactHash);
    const record: ContactSuppressionRecord = {
      contactHash: input.contactHash,
      reason: input.reason,
      sourceChannel: input.sourceChannel,
      isMinor: Boolean(existing?.isMinor || input.isMinor),
      suppressedAt: existing?.suppressedAt ?? isoNow(this.clock),
    };
    this.contactSuppressions.set(record.contactHash, record);
    const phoneHash = minorSuppressionPhoneHash(input, this.hashKey);
    if (phoneHash && !this.minorWorkerPhonesByContact.has(record.contactHash)) {
      this.minorWorkerPhonesByContact.set(record.contactHash, phoneHash);
    }
    for (const [key, cached] of this.enrichmentCache) {
      if (cached.contactHash === record.contactHash) {
        this.enrichmentCache.delete(key);
      }
    }
    return Promise.resolve({ ...record });
  }

  deleteContactSuppression(contactHash: string): Promise<{ deleted: boolean; refusedMinor?: boolean }> {
    const trimmed = contactHash.trim();
    if (!trimmed) return Promise.resolve({ deleted: false });
    const existing = this.contactSuppressions.get(trimmed);
    if (!existing) return Promise.resolve({ deleted: false });
    if (existing.isMinor) return Promise.resolve({ deleted: false, refusedMinor: true });
    this.contactSuppressions.delete(trimmed);
    return Promise.resolve({ deleted: true });
  }

  getContactTouchpointStats(contactHash: string, nowMs: number): Promise<ContactTouchpointStats> {
    const matching = this.contactTouchpoints
      .filter((tp) => tp.contactHash === contactHash)
      .sort((a, b) => b.touchedAt.localeCompare(a.touchedAt));
    const cutoff30d = nowMs - 30 * 86_400_000;
    const dayStartMs = Date.parse(new Date(nowMs).toISOString().slice(0, 10) + "T00:00:00.000Z");

    let lastColdMs: number | null = null;
    let coldTouches30d = 0;
    let unansweredColdStreak = 0;
    let streakBroken = false;
    let opTouchesToday = 0;

    for (const tp of matching) {
      const ts = Date.parse(tp.touchedAt);
      if (!Number.isFinite(ts)) continue;
      if (tp.replied) streakBroken = true;
      if (tp.isCold) {
        if (lastColdMs === null) lastColdMs = ts;
        if (ts >= cutoff30d && ts <= nowMs) coldTouches30d += 1;
        if (!streakBroken) unansweredColdStreak += 1;
      } else if (ts >= dayStartMs && ts <= nowMs) {
        opTouchesToday += 1;
      }
    }

    const daysSinceLastCold =
      lastColdMs === null ? 999 : Math.max(0, Math.floor((nowMs - lastColdMs) / 86_400_000));

    return Promise.resolve({
      contactHash,
      daysSinceLastCold,
      coldTouches30d,
      unansweredColdStreak,
      opTouchesToday,
      lastTouchedAt: matching[0]?.touchedAt ?? null,
    });
  }

  recordContactTouchpoint(input: {
    contactHash: string;
    campaignId?: string | null;
    surface: ContactTouchSurface;
    isCold: boolean;
    answered?: boolean;
  }): Promise<void> {
    this.appendContactTouchpoint({
      id: this.idGen(),
      contactHash: input.contactHash,
      campaignId: input.campaignId ?? null,
      surface: input.surface,
      isCold: input.isCold,
      replied: Boolean(input.answered),
      touchedAt: isoNow(this.clock),
    });
    return Promise.resolve();
  }

  private appendContactTouchpoint(point: ContactTouchpoint): void {
    this.contactTouchpoints.push(point);
    if (this.contactTouchpoints.length > MAX_MEMORY_APPEND_ITEMS) {
      this.contactTouchpoints.splice(0, this.contactTouchpoints.length - MAX_MEMORY_APPEND_ITEMS);
    }
  }

  getCampaignStopStats(campaignId: string): Promise<CampaignStopStats> {
    const contacted = new Set<string>();
    const stopped = new Set<string>();
    for (const { message: msg, hasSendReceipt } of this.outreach.values()) {
      if (msg.campaignId !== campaignId) continue;
      if (isUnsentGmailDraft(msg)) continue;
      if (msg.direction !== "inbound" && (hasSendReceipt || OUTREACH_CONTACT_STATES.includes(msg.status))) {
        contacted.add(msg.humanId);
      }
      const human = this.humans.get(msg.humanId);
      if (msg.status === "blocked_stop" || human?.stopped) {
        stopped.add(msg.humanId);
      }
    }
    const contactedHumans = contacted.size;
    const stoppedHumans = [...stopped].filter(id => contacted.has(id)).length;
    const stopRateBps =
      contactedHumans > 0 ? Math.round((stoppedHumans * 10_000) / contactedHumans) : 0;
    return Promise.resolve({ contactedHumans, stoppedHumans, stopRateBps });
  }

  quarantineClaimsBatch(
    ids: readonly string[],
    clusterId: string,
    reason: string,
  ): Promise<number> {
    let updated = 0;
    for (const id of ids) {
      const existing = this.antifraudClaims.get(id);
      if (!existing) continue;
      this.antifraudClaims.set(id, {
        ...existing,
        clusterId,
        status: "quarantined",
        reason,
      });
      updated += 1;
    }
    return Promise.resolve(updated);
  }

  updateBanditArmsBatch(updates: readonly BanditArmBatchUpdate[]): Promise<BanditArm[]> {
    const now = isoNow(this.clock);
    const updatedArms: BanditArm[] = [];
    for (const patch of updates) {
      const existing = this.banditArms.get(patch.id);
      if (!existing) continue;
      const next: BanditArm = {
        ...existing,
        alpha: patch.alpha,
        beta: patch.beta,
        weight: patch.weight,
        status: patch.status,
        updatedAt: now,
      };
      this.banditArms.set(patch.id, next);
      updatedArms.push({ ...next });
    }
    return Promise.resolve(updatedArms);
  }

  upsertCityPack(
    code: string,
    stage: CityLaunchStage,
    config: Record<string, unknown>,
  ): Promise<CityPackOverride> {
    const normalized = code.trim().toLowerCase();
    const record: CityPackOverride = {
      code: normalized,
      stage: normalizeCityLaunchStage(stage),
      config: { ...config },
      updatedAt: isoNow(this.clock),
    };
    this.cityPackOverrides.set(normalized, record);
    return Promise.resolve({ ...record, config: { ...record.config } });
  }

  listCityPacksOverrides(): Promise<CityPackOverride[]> {
    return Promise.resolve(
      [...this.cityPackOverrides.values()]
        .sort((a, b) => a.code.localeCompare(b.code))
        .map((c) => ({ ...c, config: { ...c.config } })),
    );
  }

  upsertDiscoveredLead(input: UpsertDiscoveredLeadInput): Promise<PersistedDiscoveredLead> {
    const city = input.city.trim().toLowerCase() || "nyc";
    const dedupeKey = input.dedupeKey.trim();
    const composite = `${city}:${dedupeKey}`;
    const existing = this.discoveredLeads.get(composite);
    const now = isoNow(this.clock);
    const record: PersistedDiscoveredLead = {
      id: existing?.id ?? input.id ?? this.idGen(),
      city,
      dedupeKey,
      source: input.source,
      category: input.category,
      title: input.title,
      url: input.url !== undefined ? input.url : (existing?.url ?? null),
      desireLane: input.desireLane !== undefined ? input.desireLane : (existing?.desireLane ?? null),
      vertical: input.vertical ?? existing?.vertical ?? "ntwrk",
      payload: input.payload ? { ...input.payload } : { ...(existing?.payload ?? {}) },
      firstSeenAt: existing?.firstSeenAt ?? now,
      lastSeenAt: now,
      convertedEntityId:
        input.convertedEntityId !== undefined
          ? input.convertedEntityId
          : (existing?.convertedEntityId ?? null),
    };
    this.discoveredLeads.set(composite, record);
    return Promise.resolve({ ...record, payload: { ...record.payload } });
  }

  listDiscoveredLeads(
    filter?: {
      city?: string;
      category?: string;
      desireLane?: string;
      vertical?: BrandAppId;
      unconvertedOnly?: boolean;
    } & PaginationFilter,
  ): Promise<PersistedDiscoveredLead[]> {
    const cityNorm = filter?.city?.trim().toLowerCase();
    const list = [...this.discoveredLeads.values()]
      .filter((l) => !cityNorm || l.city === cityNorm)
      .filter((l) => !filter?.category || l.category === filter.category)
      .filter((l) => !filter?.desireLane || l.desireLane === filter.desireLane)
      .filter((l) => !filter?.vertical || l.vertical === filter.vertical)
      .filter((l) => !filter?.unconvertedOnly || !l.convertedEntityId)
      .sort((a, b) => b.lastSeenAt.localeCompare(a.lastSeenAt))
      .map((l) => ({ ...l, payload: { ...l.payload } }));
    return Promise.resolve(paginateArray(list, filter));
  }

  upsertDesireLaneOverride(
    id: string,
    spec: Record<string, unknown>,
    enabled = true,
  ): Promise<DesireLaneOverrideRecord> {
    const key = id.trim();
    const record: DesireLaneOverrideRecord = {
      id: key,
      spec: { ...spec },
      enabled: Boolean(enabled),
      updatedAt: isoNow(this.clock),
    };
    this.desireLaneOverrides.set(key, record);
    return Promise.resolve({ ...record, spec: { ...record.spec } });
  }

  listDesireLaneOverrides(filter?: { enabledOnly?: boolean }): Promise<DesireLaneOverrideRecord[]> {
    return Promise.resolve(
      [...this.desireLaneOverrides.values()]
        .filter((d) => !filter?.enabledOnly || d.enabled)
        .sort((a, b) => a.id.localeCompare(b.id))
        .map((d) => ({ ...d, spec: { ...d.spec } })),
    );
  }

  cancelPendingOutreachForContact(opts: {
    humanIds?: readonly string[];
    contactHash?: string | null;
    contactHashes?: readonly string[];
    contactEmail?: string | null;
    reason?: string;
    markStopped?: boolean;
  }): Promise<number> {
    const targetIds = new Set<string>(opts.humanIds ?? []);
    const hashes = new Set<string>();
    if (opts.contactHash) hashes.add(opts.contactHash);
    for (const h of opts.contactHashes ?? []) {
      if (h) hashes.add(h);
    }
    const normEmail = opts.contactEmail?.trim().toLowerCase() ?? null;
    if (hashes.size > 0 || normEmail) {
      for (const h of this.humans.values()) {
        const phoneHash = this.humanPhoneHashes.get(h.id);
        const platformHash = this.humanPlatformPhoneHashes.get(h.id);
        if (
          hashes.has(h.handleOrEmailHmac) ||
          (phoneHash && hashes.has(phoneHash)) ||
          (platformHash && hashes.has(platformHash)) ||
          (normEmail && h.contactEmail?.trim().toLowerCase() === normEmail)
        ) {
          targetIds.add(h.id);
        }
      }
    }
    if (opts.markStopped !== false && targetIds.size > 0) {
      for (const hid of targetIds) {
        const existing = this.humans.get(hid);
        if (existing && !existing.stopped) {
          this.humans.set(hid, { ...existing, stopped: true });
        }
      }
    }
    let cancelled = 0;
    for (const [id, record] of this.outreach.entries()) {
      const msg = record.message;
      const pending =
        msg.status === "queued" ||
        msg.status === "drafted" ||
        GMAIL_DRAFT_STATUSES.some((status) => status === msg.status);
      const matched =
        targetIds.has(msg.humanId) ||
        (normEmail && msg.gmailRecipient?.trim().toLowerCase() === normEmail);
      if (pending && matched) {
        this.outreach.set(id, {
          ...record,
          message: { ...msg, status: "blocked_stop", gmailOpeningAt: null },
        });
        cancelled += 1;
      }
    }
    return Promise.resolve(cancelled);
  }

  resolveCrossChannelContact(opts: {
    humanIds?: readonly string[];
    contactHashes?: readonly string[];
    contactEmail?: string | null;
    handleHint?: string | null;
  }): Promise<{
    humanIds: string[];
    contactHashes: string[];
    emails: string[];
    platformPhoneHashes: string[];
    vipIds: string[];
    bdDealIds: string[];
  }> {
    const humanIds = new Set<string>(opts.humanIds ?? []);
    const contactHashes = new Set<string>((opts.contactHashes ?? []).filter(Boolean));
    const emails = new Set<string>();
    const platformPhoneHashes = new Set<string>();
    const vipIds = new Set<string>();
    const bdDealIds = new Set<string>();
    const normEmail = opts.contactEmail?.trim().toLowerCase() || null;
    const normHint = opts.handleHint?.trim().toLowerCase().replace(/^@+/, "") || null;
    if (normEmail) emails.add(normEmail);

    const expandHumans = (): boolean => {
      let grew = false;
      for (const h of this.humans.values()) {
        const phoneHash = this.humanPhoneHashes.get(h.id);
        const platformHash = this.humanPlatformPhoneHashes.get(h.id);
        const hEmail = h.contactEmail?.trim().toLowerCase() || null;
        const matched =
          humanIds.has(h.id) ||
          contactHashes.has(h.handleOrEmailHmac) ||
          (phoneHash ? contactHashes.has(phoneHash) : false) ||
          (platformHash ? contactHashes.has(platformHash) : false) ||
          (hEmail ? emails.has(hEmail) : false);
        if (!matched) continue;
        if (!humanIds.has(h.id)) {
          humanIds.add(h.id);
          grew = true;
        }
        if (h.handleOrEmailHmac && !contactHashes.has(h.handleOrEmailHmac)) {
          contactHashes.add(h.handleOrEmailHmac);
          grew = true;
        }
        if (phoneHash && !contactHashes.has(phoneHash)) {
          contactHashes.add(phoneHash);
          grew = true;
        }
        if (platformHash) {
          if (!contactHashes.has(platformHash)) {
            contactHashes.add(platformHash);
            grew = true;
          }
          platformPhoneHashes.add(platformHash);
        }
        if (hEmail && !emails.has(hEmail)) {
          emails.add(hEmail);
          grew = true;
        }
      }
      return grew;
    };

    expandHumans();
    for (const v of this.vipProspects.values()) {
      const vEmail = v.contactEmail?.trim().toLowerCase() || null;
      const vSrc = v.publicSource?.trim().toLowerCase() || "";
      const matched =
        (vEmail ? emails.has(vEmail) : false) ||
        (normHint && normHint.length >= 3 && vSrc.includes(normHint));
      if (matched) {
        vipIds.add(v.id);
        if (vEmail) emails.add(vEmail);
      }
    }
    expandHumans();
    for (const d of this.bdDeals.values()) {
      const dEmail = d.contactEmail?.trim().toLowerCase() || null;
      if (dEmail && emails.has(dEmail)) {
        bdDealIds.add(d.id);
      }
    }

    return Promise.resolve({
      humanIds: [...humanIds],
      contactHashes: [...contactHashes],
      emails: [...emails],
      platformPhoneHashes: [...platformPhoneHashes],
      vipIds: [...vipIds],
      bdDealIds: [...bdDealIds],
    });
  }

  incrementQrBatchStats(
    batchCode: string,
    delta: { scans?: number; verifiedSignups?: number },
  ): Promise<QrBatch | null> {
    const normalized = batchCode.trim().toLowerCase();
    for (const [id, batch] of this.qrBatches.entries()) {
      if (batch.batchCode.trim().toLowerCase() === normalized) {
        const next: QrBatch = {
          ...batch,
          scans: Math.max(0, batch.scans + (delta.scans ?? 0)),
          verifiedSignups: Math.max(0, batch.verifiedSignups + (delta.verifiedSignups ?? 0)),
        };
        this.qrBatches.set(id, next);
        return Promise.resolve({ ...next });
      }
    }
    return Promise.resolve(null);
  }

  recordOperatorAudit(input: RecordOperatorAuditInput): Promise<OperatorAuditEntry> {
    const entry: OperatorAuditEntry = {
      id: input.id ?? this.idGen(),
      actor: input.actor.trim() || "operator",
      action: input.action.trim(),
      targetType: input.targetType?.trim() || "system",
      targetId: input.targetId?.trim() ?? "",
      detail: { ...(input.detail ?? {}) },
      createdAt: isoNow(this.clock),
    };
    this.operatorAudit.push(entry);
    if (this.operatorAudit.length > MAX_MEMORY_APPEND_ITEMS) {
      this.operatorAudit.splice(0, this.operatorAudit.length - MAX_MEMORY_APPEND_ITEMS);
    }
    return Promise.resolve({ ...entry, detail: { ...entry.detail } });
  }

  listOperatorAudit(limit = 50): Promise<OperatorAuditEntry[]> {
    const safeLimit = Math.max(1, Math.min(MAX_LIST_LIMIT, Math.round(limit)));
    return Promise.resolve(
      this.operatorAudit
        .slice(-safeLimit)
        .reverse()
        .map((e) => ({ ...e, detail: { ...e.detail } })),
    );
  }

  getDesireLaneAggregates(campaignId?: string): Promise<DesireLaneAggregate[]> {
    const map = new Map<string, DesireLaneAggregate>();
    const ensure = (lane: string): DesireLaneAggregate => {
      let row = map.get(lane);
      if (!row) {
        row = {
          lane,
          campaigns: 0,
          tasks: 0,
          arms: 0,
          deals: 0,
          vips: 0,
          videos: 0,
          spendCents: 0,
          signups: 0,
          verifiedOutcomes: 0,
        };
        map.set(lane, row);
      }
      return row;
    };
    for (const c of this.campaigns.values()) {
      if (campaignId && c.id !== campaignId) continue;
      if (c.desireLane) {
        const row = ensure(c.desireLane);
        row.campaigns += 1;
        row.spendCents += c.spentCents;
      }
    }
    for (const t of this.tasks.values()) {
      if (campaignId && t.campaignId !== campaignId) continue;
      if (t.desireLane) ensure(t.desireLane).tasks += 1;
    }
    const armSignupsByLane = new Map<string, number>();
    const armOutcomesByLane = new Map<string, number>();
    const attrArmSignupsByLane = new Map<string, number>();
    const attrArmOutcomesByLane = new Map<string, number>();
    const attrUnattrSignupsByLane = new Map<string, number>();
    const attrUnattrOutcomesByLane = new Map<string, number>();

    for (const a of this.banditArms.values()) {
      if (campaignId && a.campaignId !== campaignId) continue;
      if (a.desireLane) {
        const row = ensure(a.desireLane);
        row.arms += 1;
        armSignupsByLane.set(a.desireLane, (armSignupsByLane.get(a.desireLane) ?? 0) + a.signups);
        armOutcomesByLane.set(
          a.desireLane,
          (armOutcomesByLane.get(a.desireLane) ?? 0) + (a.verifiedOutcomes ?? 0),
        );
      }
    }
    for (const d of this.bdDeals.values()) {
      if (campaignId && d.campaignId !== campaignId) continue;
      if (d.desireLane) ensure(d.desireLane).deals += 1;
    }
    for (const v of this.vipProspects.values()) {
      if (campaignId && v.campaignId !== campaignId) continue;
      if (v.desireLane) ensure(v.desireLane).vips += 1;
    }
    for (const vid of this.videoAssets.values()) {
      if (campaignId && vid.campaignId !== campaignId) continue;
      if (vid.desireLane) ensure(vid.desireLane).videos += 1;
    }
    for (const ev of this.attribution.values()) {
      if (campaignId && ev.campaignId !== campaignId) continue;
      if (ev.desireLane && VERIFIED_OUTCOME_EVENT_KINDS.has(ev.eventKind)) {
        ensure(ev.desireLane);
        if (ev.armId) {
          if (ev.eventKind === "signup_verified_adult") {
            attrArmSignupsByLane.set(
              ev.desireLane,
              (attrArmSignupsByLane.get(ev.desireLane) ?? 0) + ev.count,
            );
          }
          attrArmOutcomesByLane.set(
            ev.desireLane,
            (attrArmOutcomesByLane.get(ev.desireLane) ?? 0) + ev.count,
          );
        } else {
          if (ev.eventKind === "signup_verified_adult") {
            attrUnattrSignupsByLane.set(
              ev.desireLane,
              (attrUnattrSignupsByLane.get(ev.desireLane) ?? 0) + ev.count,
            );
          }
          attrUnattrOutcomesByLane.set(
            ev.desireLane,
            (attrUnattrOutcomesByLane.get(ev.desireLane) ?? 0) + ev.count,
          );
        }
      }
    }
    for (const [lane, row] of map.entries()) {
      row.signups =
        Math.max(armSignupsByLane.get(lane) ?? 0, attrArmSignupsByLane.get(lane) ?? 0) +
        (attrUnattrSignupsByLane.get(lane) ?? 0);
      row.verifiedOutcomes =
        Math.max(armOutcomesByLane.get(lane) ?? 0, attrArmOutcomesByLane.get(lane) ?? 0) +
        (attrUnattrOutcomesByLane.get(lane) ?? 0);
    }
    return Promise.resolve([...map.values()].sort((a, b) => a.lane.localeCompare(b.lane)));
  }

  getCityReadinessAggregates(): Promise<CityReadinessAggregate[]> {
    const map = new Map<string, CityReadinessAggregate>();
    const ensure = (city: string): CityReadinessAggregate => {
      const code = city.trim().toLowerCase() || "nyc";
      let row = map.get(code);
      if (!row) {
        row = {
          city: code,
          campaigns: 0,
          activeCampaigns: 0,
          tasks: 0,
          dealsLive: 0,
          dealsTotal: 0,
          vips: 0,
          qrBatches: 0,
          verifiedSignups: 0,
          spentCents: 0,
          monthlyBudgetCents: 0,
        };
        map.set(code, row);
      }
      return row;
    };
    for (const c of this.campaigns.values()) {
      const row = ensure(c.city);
      row.campaigns += 1;
      if (c.status === "active") row.activeCampaigns += 1;
      row.spentCents += c.spentCents;
      row.monthlyBudgetCents += c.monthlyBudgetCents;
    }
    for (const t of this.tasks.values()) ensure(t.city).tasks += 1;
    for (const d of this.bdDeals.values()) {
      const row = ensure(d.city);
      row.dealsTotal += 1;
      if (d.stage === "live" || d.stage === "audited" || d.stage === "kit_shipped") {
        row.dealsLive += 1;
      }
    }
    for (const v of this.vipProspects.values()) ensure(v.city).vips += 1;
    for (const q of this.qrBatches.values()) ensure(q.city).qrBatches += 1;
    for (const ev of this.attribution.values()) {
      if (ev.eventKind === "signup_verified_adult") {
        ensure(ev.city).verifiedSignups += ev.count;
      }
    }
    return Promise.resolve([...map.values()].sort((a, b) => a.city.localeCompare(b.city)));
  }

  getEnrichmentCache(cacheKey: string, nowMs: number): Promise<EnrichmentCacheEntry | null> {
    const existing = this.enrichmentCache.get(cacheKey);
    if (!existing) return Promise.resolve(null);
    const expiresMs = Date.parse(existing.expiresAt);
    if (Number.isFinite(expiresMs) && expiresMs <= nowMs) {
      this.enrichmentCache.delete(cacheKey);
      return Promise.resolve(null);
    }
    return Promise.resolve({ ...existing, payload: { ...existing.payload } });
  }

  upsertEnrichmentCache(entry: EnrichmentCacheEntry): Promise<EnrichmentCacheEntry> {
    const stored: EnrichmentCacheEntry = {
      ...entry,
      payload: { ...entry.payload },
    };
    this.enrichmentCache.set(stored.cacheKey, stored);
    trimMapFifo(this.enrichmentCache, MAX_MEMORY_APPEND_ITEMS);
    return Promise.resolve({ ...stored, payload: { ...stored.payload } });
  }

  purgeEnrichmentCacheByContactHash(contactHash: string): Promise<number> {
    let removed = 0;
    for (const [key, cached] of this.enrichmentCache) {
      if (cached.contactHash === contactHash) {
        this.enrichmentCache.delete(key);
        removed += 1;
      }
    }
    return Promise.resolve(removed);
  }

  recordApolloCredit(
    input: Omit<ApolloCreditLedgerEntry, "id" | "createdAt">,
  ): Promise<ApolloCreditLedgerEntry> {
    const existing = this.apolloCreditByKey.get(input.idempotencyKey);
    if (existing) return Promise.resolve({ ...existing });
    const entry: ApolloCreditLedgerEntry = {
      id: String(this.nextApolloCreditId++),
      campaignId: input.campaignId ?? null,
      operation: input.operation,
      credits: Math.max(0, Math.round(input.credits)),
      costCents: Math.max(0, Math.round(input.costCents)),
      cacheHit: Boolean(input.cacheHit),
      dryRun: Boolean(input.dryRun),
      idempotencyKey: input.idempotencyKey,
      createdAt: isoNow(this.clock),
    };
    this.apolloCreditLedger.push(entry);
    this.apolloCreditByKey.set(entry.idempotencyKey, entry);
    if (this.apolloCreditLedger.length > MAX_MEMORY_APPEND_ITEMS) {
      const dropped = this.apolloCreditLedger.shift();
      if (dropped) this.apolloCreditByKey.delete(dropped.idempotencyKey);
    }
    return Promise.resolve({ ...entry });
  }

  getApolloCreditUsage(nowMs: number): Promise<ApolloCreditUsageSummary> {
    return Promise.resolve(this.apolloCreditUsage(nowMs));
  }

  holdApolloCredit(input: ApolloCreditHoldInput): Promise<ApolloCreditAdmission> {
    const campaign = input.campaignId ? this.campaigns.get(input.campaignId) : null;
    const lockdown = campaign?.riskDial === "lockdown" || campaign?.status === "paused";
    const now = this.clock.now();
    const cached = this.enrichmentCache.get(input.lookupKey);
    if (!lockdown && cached && Date.parse(cached.expiresAt) > now) {
      return Promise.resolve({ kind: "cached", entry: cached });
    }
    const denied = apolloHoldDenied(
      input,
      this.apolloCreditUsage(now),
      !input.campaignId || campaign?.billingArmed === true || Boolean(input.allowUnarmedMockTwin),
      lockdown,
    );
    if (denied) return Promise.resolve({ kind: "blocked", reason: denied });
    for (const held of this.apolloCreditHolds.values()) {
      if (held.input.operation === input.operation && held.input.lookupKey === input.lookupKey) {
        return Promise.resolve({ kind: "blocked", reason: "apollo_enrichment_pending" });
      }
    }
    const id = this.idGen();
    this.apolloCreditHolds.set(id, { input, createdAtMs: now });
    return Promise.resolve({ kind: "held", id });
  }

  async settleApolloCredit(id: string, credits: 0 | 1, cache?: EnrichmentCacheEntry): Promise<void> {
    const held = this.apolloCreditHolds.get(id);
    if (!held) return;
    if (cache) await this.upsertEnrichmentCache(cache);
    const receipt = this.recordApolloCredit({
      campaignId: held.input.campaignId,
      operation: held.input.operation,
      credits,
      costCents: credits * held.input.costCents,
      cacheHit: false,
      dryRun: false,
      idempotencyKey: `${APOLLO_SETTLEMENT_KEY_PREFIX}${id}`,
    });
    this.apolloCreditHolds.delete(id);
    await receipt;
  }

  private apolloCreditUsage(nowMs: number): ApolloCreditUsageSummary {
    const dayPrefix = new Date(nowMs).toISOString().slice(0, 10);
    const monthPrefix = dayPrefix.slice(0, 7);
    let creditsUsedToday = 0;
    let creditsUsedMonth = 0;
    let searchCallsToday = 0;
    let cacheHitsToday = 0;
    let totalCallsToday = 0;

    for (const row of this.apolloCreditLedger) {
      const rowMonth = row.createdAt.slice(0, 7);
      const rowDay = row.createdAt.slice(0, 10);
      if (rowMonth === monthPrefix) {
        if (!row.dryRun && !row.cacheHit) {
          creditsUsedMonth += row.credits;
        }
      }
      if (rowDay === dayPrefix) {
        totalCallsToday += 1;
        if (row.cacheHit) cacheHitsToday += 1;
        if (row.operation === "people_search" && !row.cacheHit) {
          searchCallsToday += 1;
        }
        if (!row.dryRun && !row.cacheHit) {
          creditsUsedToday += row.credits;
        }
      }
    }

    return {
      day: dayPrefix,
      month: monthPrefix,
      creditsUsedToday,
      creditsUsedMonth,
      creditsHeld: this.apolloCreditHolds.size,
      searchCallsToday,
      cacheHitsToday,
      totalCallsToday,
      cacheHitRate: totalCallsToday > 0 ? Number((cacheHitsToday / totalCallsToday).toFixed(4)) : 0,
    };
  }

  recordPlatformInteraction(
    input: Omit<PlatformInteractionRecord, "id" | "createdAt">,
  ): Promise<PlatformInteractionRecord> {
    const record: PlatformInteractionRecord = {
      id: this.idGen(),
      campaignId: input.campaignId ?? null,
      platform: input.platform,
      channelAccountId: input.channelAccountId ?? null,
      contactHash: input.contactHash,
      direction: input.direction,
      interactionKind: input.interactionKind,
      reportRiskScore: Math.max(0, Math.min(100, Math.round(input.reportRiskScore))),
      outcome: input.outcome,
      createdAt: isoNow(this.clock),
    };
    this.platformInteractions.push(record);
    if (this.platformInteractions.length > MAX_MEMORY_APPEND_ITEMS) {
      this.platformInteractions.splice(0, this.platformInteractions.length - MAX_MEMORY_APPEND_ITEMS);
    }
    return Promise.resolve({ ...record });
  }

  listPlatformInteractions(filter?: {
    campaignId?: string;
    platform?: PlatformInteractionRecord["platform"];
    channelAccountId?: string;
    contactHash?: string;
    limit?: number;
    offset?: number;
  }): Promise<PlatformInteractionRecord[]> {
    const matching = this.platformInteractions
      .filter((r) => !filter?.campaignId || r.campaignId === filter.campaignId)
      .filter((r) => !filter?.platform || r.platform === filter.platform)
      .filter((r) => !filter?.channelAccountId || r.channelAccountId === filter.channelAccountId)
      .filter((r) => !filter?.contactHash || r.contactHash === filter.contactHash)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map((r) => ({ ...r }));
    return Promise.resolve(paginateArray(matching, filter));
  }

  upsertIntakeCandidate(
    input: Omit<IntakeCandidateRecord, "id" | "createdAt" | "updatedAt" | "desireLane"> & {
      id?: string;
      desireLane?: DesireLaneId | null;
    },
  ): Promise<IntakeCandidateRecord> {
    const now = isoNow(this.clock);
    const existingId = this.intakeByContactHash.get(input.contactHash);
    const existing = existingId ? this.intakeCandidates.get(existingId) : undefined;
    const minAge = minAgeReading(existing?.statedAge, input.statedAge);
    const sourcePlatform = existing && !isDatingIntakeSource(existing.sourcePlatform) &&
      isDatingIntakeSource(input.sourcePlatform)
      ? input.sourcePlatform
      : existing?.sourcePlatform ?? input.sourcePlatform;
    const record: IntakeCandidateRecord = {
      id: existing?.id ?? input.id ?? this.idGen(),
      campaignId: input.campaignId ?? existing?.campaignId ?? null,
      city: input.city,
      targetAppId: input.targetAppId,
      desireLane: input.desireLane ?? existing?.desireLane ?? null,
      sourcePlatform,
      contactHash: input.contactHash,
      statedAge: minAge,
      qualityScore: Math.max(0, Math.min(100, Math.round(input.qualityScore))),
      scoreBreakdown: { ...input.scoreBreakdown },
      valueDelivered: Boolean(existing?.valueDelivered || input.valueDelivered),
      explicitPositiveSignal: Boolean(existing?.explicitPositiveSignal || input.explicitPositiveSignal),
      inviteAttempts: Math.max(existing?.inviteAttempts ?? 0, input.inviteAttempts),
      status: input.status,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    this.intakeCandidates.set(record.id, record);
    this.intakeByContactHash.set(record.contactHash, record.id);
    return Promise.resolve({ ...record, scoreBreakdown: { ...record.scoreBreakdown } });
  }

  getIntakeCandidate(id: string): Promise<IntakeCandidateRecord | null> {
    const found = this.intakeCandidates.get(id);
    return Promise.resolve(
      found ? { ...found, scoreBreakdown: { ...found.scoreBreakdown } } : null,
    );
  }

  getIntakeCandidateByHash(contactHash: string): Promise<IntakeCandidateRecord | null> {
    const id = this.intakeByContactHash.get(contactHash);
    if (!id) return Promise.resolve(null);
    return this.getIntakeCandidate(id);
  }

  listIntakeCandidates(filter?: {
    campaignId?: string;
    city?: string;
    status?: IntakeCandidateStatus;
    limit?: number;
    offset?: number;
  }): Promise<IntakeCandidateRecord[]> {
    const matching = [...this.intakeCandidates.values()]
      .filter((c) => !filter?.campaignId || c.campaignId === filter.campaignId)
      .filter((c) => !filter?.city || c.city === filter.city)
      .filter((c) => !filter?.status || c.status === filter.status)
      .sort((a, b) => b.qualityScore - a.qualityScore || b.updatedAt.localeCompare(a.updatedAt))
      .map((c) => ({ ...c, scoreBreakdown: { ...c.scoreBreakdown } }));
    return Promise.resolve(paginateArray(matching, filter));
  }

  updateIntakeCandidate(
    id: string,
    patch: Partial<
      Pick<
        IntakeCandidateRecord,
        | "qualityScore"
        | "scoreBreakdown"
        | "valueDelivered"
        | "explicitPositiveSignal"
        | "inviteAttempts"
        | "status"
        | "statedAge"
      >
    >,
  ): Promise<IntakeCandidateRecord> {
    const existing = this.intakeCandidates.get(id);
    if (!existing) return Promise.reject(new Error(`Intake candidate not found: ${id}`));
    const next: IntakeCandidateRecord = {
      ...existing,
      qualityScore:
        patch.qualityScore !== undefined
          ? Math.max(0, Math.min(100, Math.round(patch.qualityScore)))
          : existing.qualityScore,
      scoreBreakdown: patch.scoreBreakdown ? { ...patch.scoreBreakdown } : existing.scoreBreakdown,
      valueDelivered:
        patch.valueDelivered !== undefined ? Boolean(patch.valueDelivered) : existing.valueDelivered,
      explicitPositiveSignal:
        patch.explicitPositiveSignal !== undefined
          ? Boolean(patch.explicitPositiveSignal)
          : existing.explicitPositiveSignal,
      inviteAttempts:
        patch.inviteAttempts !== undefined
          ? Math.max(existing.inviteAttempts, Math.round(patch.inviteAttempts))
          : existing.inviteAttempts,
      status: patch.status ?? existing.status,
      statedAge:
        patch.statedAge !== undefined
          ? minAgeReading(existing.statedAge, patch.statedAge)
          : existing.statedAge,
      updatedAt: isoNow(this.clock),
    };
    this.intakeCandidates.set(id, next);
    return Promise.resolve({ ...next, scoreBreakdown: { ...next.scoreBreakdown } });
  }

  recordIntakeInvite(candidate: IntakeCandidateRecord): Promise<IntakeCandidateRecord | null> {
    const existing = this.intakeCandidates.get(candidate.id);
    if (
      !existing ||
      existing.inviteAttempts !== 0 ||
      existing.contactHash !== candidate.contactHash ||
      existing.campaignId !== candidate.campaignId ||
      existing.city !== candidate.city ||
      existing.targetAppId !== candidate.targetAppId ||
      existing.sourcePlatform !== candidate.sourcePlatform ||
      existing.statedAge !== candidate.statedAge ||
      existing.qualityScore !== candidate.qualityScore ||
      existing.status !== candidate.status ||
      this.contactSuppressions.has(candidate.contactHash)
    ) {
      return Promise.resolve(null);
    }

    const next: IntakeCandidateRecord = {
      ...existing,
      valueDelivered: true,
      explicitPositiveSignal: true,
      inviteAttempts: 1,
      status: "invited",
      updatedAt: isoNow(this.clock),
    };
    void this.recordContactTouchpoint({
      contactHash: next.contactHash,
      campaignId: next.campaignId,
      surface: "intake",
      isCold: false,
      answered: true,
    });
    this.intakeCandidates.set(next.id, next);
    return Promise.resolve({ ...next, scoreBreakdown: { ...next.scoreBreakdown } });
  }

  getRuntimeState<T = Record<string, unknown>>(stateKey: string): Promise<T | null> {
    const key = stateKey.trim();
    if (!key || !this.runtimeState.has(key)) return Promise.resolve(null);
    const val = this.runtimeState.get(key);
    return Promise.resolve(structuredClone(val) as T);
  }

  setRuntimeState(stateKey: string, state: unknown): Promise<void> {
    const key = stateKey.trim();
    if (!key) return Promise.reject(new Error("Runtime state key is required"));
    this.runtimeState.set(key, structuredClone(state));
    return Promise.resolve();
  }

  deleteRuntimeState(stateKey: string): Promise<void> {
    const key = stateKey.trim();
    if (key) this.runtimeState.delete(key);
    return Promise.resolve();
  }

  verifyDtmfChallengeAtomic<TChallenge extends { failedAttempts?: number }>(
    stateKey: string,
    verifyFn: (challenge: TChallenge) => { readonly verified: boolean; readonly reason?: string },
    maxFailedAttempts: number,
  ): Promise<{ readonly verified: boolean; readonly reason?: string }> {
    const key = stateKey.trim();
    if (!key || !this.runtimeState.has(key)) {
      return Promise.resolve({ verified: false, reason: "dtmf_challenge_missing_or_expired" });
    }
    const challenge = structuredClone(this.runtimeState.get(key)) as TChallenge;
    const priorFailures = challenge.failedAttempts ?? 0;
    if (priorFailures >= maxFailedAttempts) {
      this.runtimeState.delete(key);
      return Promise.resolve({ verified: false, reason: "dtmf_max_attempts_exceeded" });
    }
    const res = verifyFn(challenge);
    if (res.verified) {
      this.runtimeState.delete(key);
      return Promise.resolve(res);
    }
    if (res.reason === "dtmf_challenge_expired") {
      this.runtimeState.delete(key);
      return Promise.resolve(res);
    }
    const nextFailures = priorFailures + 1;
    if (nextFailures >= maxFailedAttempts) {
      this.runtimeState.delete(key);
      return Promise.resolve({ verified: false, reason: "dtmf_max_attempts_exceeded" });
    }
    this.runtimeState.set(key, { ...challenge, failedAttempts: nextFailures });
    return Promise.resolve(res);
  }

  async applyBanditObservationAtomic(
    campaignId: string,
    computeUpdate: (arms: BanditArm[]) => UpsertBanditArmInput | null,
  ): Promise<BanditArm | null> {
    const arms = await this.listBanditArms({ campaignId, limit: 200 });
    const update = computeUpdate(arms);
    if (!update) return null;
    return this.upsertBanditArm(update);
  }

  upsertAnalyticsRollup(input: {
    rollupKey: string;
    rollupKind: AnalyticsRollupKind;
    city?: string | null;
    appId?: string | null;
    bucketDay?: string | null;
    metrics: Record<string, unknown>;
  }): Promise<AnalyticsRollupRecord> {
    const key = input.rollupKey.trim();
    if (!key) return Promise.reject(new Error("rollupKey is required"));
    const rec: AnalyticsRollupRecord = {
      rollupKey: key,
      rollupKind: input.rollupKind,
      city: input.city?.trim().toLowerCase() || null,
      appId: input.appId?.trim().toLowerCase() || null,
      bucketDay: input.bucketDay?.trim() || null,
      metrics: structuredClone(input.metrics),
      updatedAt: isoNow(this.clock),
    };
    this.analyticsRollups.set(key, rec);
    return Promise.resolve(structuredClone(rec));
  }

  getAnalyticsRollup(rollupKey: string): Promise<AnalyticsRollupRecord | null> {
    const found = this.analyticsRollups.get(rollupKey.trim());
    return Promise.resolve(found ? structuredClone(found) : null);
  }

  listAnalyticsRollups(filter?: {
    rollupKind?: AnalyticsRollupKind;
    city?: string;
    limit?: number;
  }): Promise<AnalyticsRollupRecord[]> {
    const limit = Math.max(1, Math.min(500, filter?.limit ?? 100));
    const cityNorm = filter?.city?.trim().toLowerCase();
    const list = [...this.analyticsRollups.values()]
      .filter((r) => (!filter?.rollupKind || r.rollupKind === filter.rollupKind))
      .filter((r) => (!cityNorm || r.city === cityNorm))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .slice(0, limit)
      .map((r) => structuredClone(r));
    return Promise.resolve(list);
  }

  upsertTrajectoryManifest(
    input: PersistedTrajectoryManifestInput,
  ): Promise<PersistedTrajectoryManifest> {
    const traceId = input.traceId.trim();
    if (!traceId) return Promise.reject(new Error("traceId is required"));
    const rec: PersistedTrajectoryManifest = {
      traceId,
      appId: input.appId?.trim() || "marketing",
      kind: input.kind?.trim() || "agent_turn",
      entityId: input.entityId ?? null,
      status: input.status?.trim() || "ok",
      startedAt: Math.round(input.startedAt),
      endedAt: input.endedAt != null ? Math.round(input.endedAt) : null,
      spanCount: Math.max(0, Math.round(input.spanCount ?? 0)),
      flags: [...(input.flags ?? [])],
      manifest: structuredClone(input.manifest ?? {}),
      updatedAt: isoNow(this.clock),
    };
    this.trajectoryManifests.set(traceId, rec);
    trimMapFifo(this.trajectoryManifests, MAX_MEMORY_APPEND_ITEMS);
    return Promise.resolve(structuredClone(rec));
  }

  getTrajectoryManifest(traceId: string): Promise<PersistedTrajectoryManifest | null> {
    const found = this.trajectoryManifests.get(traceId.trim());
    return Promise.resolve(found ? structuredClone(found) : null);
  }

  listTrajectoryManifests(filter?: {
    appId?: string;
    kind?: string;
    status?: string;
    flag?: string;
    limit?: number;
  }): Promise<PersistedTrajectoryManifest[]> {
    const limit = Math.max(1, Math.min(500, filter?.limit ?? 50));
    const list = [...this.trajectoryManifests.values()]
      .filter((m) => (!filter?.appId || m.appId === filter.appId))
      .filter((m) => (!filter?.kind || m.kind === filter.kind))
      .filter((m) => (!filter?.status || m.status === filter.status))
      .filter((m) => (!filter?.flag || m.flags.includes(filter.flag)))
      .sort((a, b) => b.startedAt - a.startedAt)
      .slice(0, limit)
      .map((m) => structuredClone(m));
    return Promise.resolve(list);
  }

  createAdCampaign(input: CreateAdCampaignInput): Promise<AdCampaignRecord> {
    const now = isoNow(this.clock);
    const id = input.id?.trim() || defaultId();
    const rec: AdCampaignRecord = {
      id,
      platform: input.platform,
      appId: input.appId,
      city: input.city.trim().toLowerCase() || "nyc",
      name: input.name.trim(),
      dailyBudgetCents: Math.max(1, Math.round(input.dailyBudgetCents)),
      destinationUrl: input.destinationUrl.trim(),
      status: input.status ?? "active",
      externalRef: input.externalRef ?? null,
      campaignId: input.campaignId ?? null,
      metadata: structuredClone(input.metadata ?? {}),
      createdAt: now,
      updatedAt: now,
    };
    this.adCampaigns.set(id, rec);
    return Promise.resolve(structuredClone(rec));
  }

  getAdCampaign(id: string): Promise<AdCampaignRecord | null> {
    const found = this.adCampaigns.get(id.trim());
    return Promise.resolve(found ? structuredClone(found) : null);
  }

  listAdCampaigns(filter?: {
    platform?: AdCampaignPlatform;
    status?: AdCampaignStatus;
    city?: string;
    limit?: number;
  }): Promise<AdCampaignRecord[]> {
    const limit = Math.max(1, Math.min(500, filter?.limit ?? 100));
    const cityNorm = filter?.city?.trim().toLowerCase();
    const list = [...this.adCampaigns.values()]
      .filter((c) => (!filter?.platform || c.platform === filter.platform))
      .filter((c) => (!filter?.status || c.status === filter.status))
      .filter((c) => (!cityNorm || c.city === cityNorm))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, limit)
      .map((c) => structuredClone(c));
    return Promise.resolve(list);
  }

  updateAdCampaignStatus(
    id: string,
    patch: { status: AdCampaignStatus; externalRef?: string | null; metadata?: Record<string, unknown> },
  ): Promise<AdCampaignRecord> {
    const existing = this.adCampaigns.get(id.trim());
    if (!existing) return Promise.reject(new Error(`Ad campaign not found: ${id}`));
    const updated: AdCampaignRecord = {
      ...existing,
      status: patch.status,
      externalRef: patch.externalRef !== undefined ? patch.externalRef : existing.externalRef,
      metadata: patch.metadata ? { ...existing.metadata, ...structuredClone(patch.metadata) } : existing.metadata,
      updatedAt: isoNow(this.clock),
    };
    this.adCampaigns.set(updated.id, updated);
    return Promise.resolve(structuredClone(updated));
  }

  resolveDeviceTakeover(
    deviceId: string,
    input?: { resolution?: "completed" | "dismissed"; note?: string | null },
  ): Promise<DeviceNode> {
    const existing = this.devices.get(deviceId.trim());
    if (!existing) return Promise.reject(new Error(`Device not found: ${deviceId}`));
    const nowMs = this.clock.now();
    const nextStatus = deriveDeviceTelemetryStatus(
      true,
      existing.batteryPct,
      existing.tempC,
      "online",
      false,
    );
    const updated: StoredDeviceNode = {
      ...existing,
      status: nextStatus,
      leaseHolder: null,
      leaseExpiresAt: null,
      lastSeenAt: new Date(nowMs).toISOString(),
    };
    this.devices.set(updated.id, updated);
    if (input?.resolution || input?.note) {
      this.runtimeState.set(`device_takeover_resolution:${updated.id}`, {
        resolution: input.resolution ?? "completed",
        note: input.note ?? null,
        resolvedAt: updated.lastSeenAt,
      });
    }
    return Promise.resolve(this.mapDevice(updated, deviceActionUtcDay(nowMs)));
  }
}

// ============================================================================
// PgMarketingStore (Node 26 postgres.ts against marketing.* schema)
// ============================================================================

type Row = Record<string, unknown>;

function reportableOutreach(sql: SQL) {
  return sql`m.status <> all(${[...GMAIL_DRAFT_STATUSES, "gmail_discarded", "drafted"]}::text[])
             and (m.gmail_recipient is null or m.status in ('sent', 'delivered', 'replied', 'bounced'))`;
}

function asStr(v: unknown, fallback = ""): string {
  if (typeof v === "string") return v;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  return fallback;
}

function asOptStr(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  return asStr(v);
}

function asNum(v: unknown, fallback = 0): number {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string") {
    const parsed = Number(v);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

function asOptNum(v: unknown): number | null {
  if (v === null || v === undefined) return null;
  const n = asNum(v, Number.NaN);
  return Number.isFinite(n) ? n : null;
}

function asBool(v: unknown): boolean {
  return Boolean(v);
}

function toIso(v: unknown): string {
  if (v instanceof Date) return v.toISOString();
  if (typeof v === "string") return new Date(v).toISOString();
  return new Date(0).toISOString();
}

function toIsoOrNull(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  return toIso(v);
}

function toJsonObj(v: unknown): Record<string, unknown> {
  if (v && typeof v === "object" && !Array.isArray(v)) return v as Record<string, unknown>;
  if (typeof v === "string") {
    try {
      const parsed: unknown = JSON.parse(v);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return {};
    }
  }
  return {};
}

function toStringArray(v: unknown): string[] {
  if (Array.isArray(v)) return v.map((item) => asStr(item));
  if (typeof v === "string") {
    try {
      const parsed: unknown = JSON.parse(v);
      if (Array.isArray(parsed)) return (parsed as unknown[]).map((item) => asStr(item));
    } catch {
      return [];
    }
  }
  return [];
}

function authModeFromDb(mode: string): AgentAuthMode {
  return mode === "api_key" ? "api" : (mode as AgentAuthMode);
}

function channelStatusFromDb(status: string): ChannelAccount["status"] {
  if (status === "retired") return "disabled";
  if (status === "needs_takeover") return "cooldown";
  return status as ChannelAccount["status"];
}

function outreachDbToChannel(dbCh: string, templateId?: string | null): OutreachChannel {
  if (templateId && templateId.startsWith("ch:")) {
    return templateId.slice(3) as OutreachChannel;
  }
  if (dbCh === "craigslist_relay") return "craigslist";
  if (dbCh === "x_dm") return "x";
  if (dbCh === "ig_dm") return "instagram";
  if (dbCh === "eliza_deliver") return "sms_opted_in";
  return (dbCh === "other" ? "email" : dbCh) as OutreachChannel;
}

function payoutRailFromDb(rail: string, meta: Record<string, unknown>): PayoutRail {
  if (rail === "usdc_direct" || meta["payoutRail"] === "usdc_direct") return "usdc_direct";
  if (rail === "agency_invoice" || rail === "platform_escrow") return "fiat_stripe";
  return rail as PayoutRail;
}

function attributionKindFromDb(dbType: string): AttributionEvent["eventKind"] {
  if (dbType === "signup_verified_18plus" || dbType === "signup_verified_adult") {
    return "signup_verified_adult";
  }
  if (dbType === "video_view_snapshot" || dbType === "video_view") return "video_view";
  if (
    dbType === "qr_scan" ||
    dbType === "link_click" ||
    dbType === "site_visit" ||
    dbType === "outreach_sent" ||
    dbType === "outreach_replied" ||
    dbType === "cta_triggered" ||
    dbType === "signup_started" ||
    dbType === "onboarding_completed" ||
    dbType === "first_proposal_received" ||
    dbType === "first_match_accepted" ||
    dbType === "irl_meeting_confirmed" ||
    dbType === "second_meetup_retained" ||
    dbType === "intro_or_hire_unlocked" ||
    dbType === "t3_match_verified"
  ) {
    return dbType;
  }
  return "qr_scan";
}

function firstRow(rows: unknown): Row | undefined {
  return Array.isArray(rows) ? (rows[0] as Row | undefined) : undefined;
}

function allRows(rows: unknown): Row[] {
  return Array.isArray(rows) ? (rows as Row[]) : [];
}

export class PgMarketingStore implements MarketingStore {
  readonly sql: SQL;
  readonly clock: Clock;
  private readonly owned: boolean;
  private readonly idGen: () => string;
  private readonly hashKey?: string;
  private readonly verifiedFiatDestinations?: VerifiedFiatDestinations;

  constructor(
    db: string | SQL,
    opts: { clock?: Clock; idGen?: () => string; hashKey?: string; verifiedFiatDestinations?: VerifiedFiatDestinations } = {},
  ) {
    this.owned = typeof db === "string";
    this.sql = typeof db === "string" ? new SQL({ url: db, max: 12 }) : db;
    this.clock = opts.clock ?? new RealClock();
    this.idGen = opts.idGen ?? defaultId;
    this.hashKey = opts.hashKey;
    this.verifiedFiatDestinations = opts.verifiedFiatDestinations;
  }

  async close(): Promise<void> {
    if (this.owned) await (this.sql as unknown as { close(): Promise<void> }).close();
  }

  hasVerifiedFiatDestinations(): boolean {
    return this.verifiedFiatDestinations !== undefined;
  }

  private async hasMinorWorkerDecision(tx: SQL, human: HumanPartner | null): Promise<boolean> {
    if (!human) return false;
    const hashes = workerContactHashes(human, this.hashKey);
    const row = firstRow(await tx`
      select exists (
        select 1
        from marketing.humans worker
        join marketing.contact_suppression suppression on (
          suppression.contact_hash = any(${hashes}::text[])
          or suppression.contact_hash in (worker.phone_hash, worker.platform_phone_hash)
          or suppression.worker_phone_hash = worker.phone_hash
        )
        where worker.id = ${human.id} and suppression.is_minor
      ) as minor
    `);
    return asBool(row?.minor);
  }

  getSql(): SQL | null {
    return this.sql;
  }

  /** Apply apps/marketing/db/schema.sql (idempotent). */
  async migrate(): Promise<void> {
    await this.sql.begin(async tx => {
      await lockDatabaseMigrations(tx);
      await tx.unsafe(await fileAt(new URL("../db/schema.sql", import.meta.url)).text());
      await installPendingPlatformStopQueue(tx);
    });
  }

  private async dailySpentForCampaign(
    q: SQL,
    campaignId: string,
    meta: Record<string, unknown>,
  ): Promise<number> {
    const dayStart = utcDayStartIso(this.clock);
    const resetAt = typeof meta["dailyResetAt"] === "string" ? meta["dailyResetAt"] : null;
    const since = resetAt && resetAt > dayStart ? resetAt : dayStart;
    const rows = await q`
      select
        coalesce(sum(delta_cents), 0)::int as activity,
        (select held from marketing.fiat_payout_holds where campaign_id = ${campaignId}) as held
      from marketing.budget_daily_activity
      where campaign_id = ${campaignId}
        and window_at >= ${new Date(since)}
    `;
    const r = firstRow(rows);
    return Math.max(0, asNum(r?.activity)) + asNum(r?.held);
  }

  private async fiatHeldForCampaign(q: SQL, campaignId: string): Promise<number> {
    const row = firstRow(await q`
      select held from marketing.fiat_payout_holds where campaign_id = ${campaignId}
    `);
    return asNum(row?.held);
  }

  private mapCampaign(r: Row, dailySpentCents?: number): Campaign {
    const riskDialRaw = asStr(r.risk_dial, "conservative");
    const statusRaw = asStr(r.status, "active");
    const meta = toJsonObj(r.metadata);
    const notes = typeof meta["notes"] === "string" ? meta["notes"] : null;
    return {
      id: asStr(r.id),
      slug: asStr(r.slug),
      name: asStr(r.name),
      city: asStr(r.city, "nyc"),
      appId: asStr(r.app_id, "all") as AppId,
      desireLane: asOptStr(r.desire_lane),
      riskZone: asStr(r.risk_zone, "zone_2_amber") as RiskZone,
      riskDial: (riskDialRaw === "normal" ? "balanced" : riskDialRaw) as RiskDial,
      monthlyBudgetCents: asNum(r.monthly_budget_cents),
      dailyCapCents: asNum(r.daily_cap_cents),
      maxTaskCents: asNum(r.max_task_cents),
      reservedCents: asNum(r.reserved_cents),
      spentCents: asNum(r.spent_cents),
      dailySpentCents:
        dailySpentCents !== undefined
          ? dailySpentCents
          : asNum(r.computed_daily_spent_cents ?? r.daily_spent_cents),
      billingArmed: asBool(r.billing_armed),
      slopCashEnabled: asBool(r.slop_cash_enabled),
      status: statusRaw as Campaign["status"],
      notes,
      createdAt: toIso(r.created_at),
      updatedAt: toIso(r.updated_at),
    };
  }

  private mapAgent(r: Row): MarketingAgent {
    const rawPersona = asStr(r.persona_id);
    const persona = (rawPersona === "eliza" ? "operator" : rawPersona) as PersonaId;
    const rawApp = asStr(r.app_id, "ntwrk");
    const appId = (rawApp === "all" ? "ntwrk" : rawApp) as BrandAppId;
    return {
      id: asStr(r.id),
      personaId: persona,
      displayName: asStr(r.display_name),
      appId,
      provider: asStr(r.provider, "chatgpt") as SubscriptionProvider,
      failoverProvider: asOptStr(r.failover_provider) as SubscriptionProvider | null,
      authMode: authModeFromDb(asStr(r.auth_mode, "cli")),
      sessionRef: asStr(r.session_ref),
      sessionHealthy: asBool(r.session_healthy),
      dailyTurnCap: asNum(r.daily_turn_cap, DEFAULT_DAILY_TURN_CAP),
      turnsUsedToday: asNum(r.turns_used_today),
      cooldownUntil: toIsoOrNull(r.cooldown_until),
      status: asStr(r.status, "idle") as AgentStatus,
      updatedAt: toIso(r.updated_at),
    };
  }

  private mapDevice(r: Row, currentDay = deviceActionUtcDay(this.clock.now())): DeviceNode {
    const rawPlatform = asStr(r.platform, "android");
    const platform: DevicePlatform =
      rawPlatform === "macbook" || rawPlatform === "ios" ? rawPlatform : "android";
    const rawAssigned = asOptStr(r.assigned_persona);
    return {
      id: asStr(r.id),
      label: asStr(r.label),
      platform,
      hostMachine: asStr(r.host_machine, "local-macbook"),
      serialOrUdid: asStr(r.serial_or_udid),
      assignedPersona: (rawAssigned === "eliza" ? "operator" : rawAssigned) as PersonaId | null,
      simCarrier: asOptStr(r.sim_carrier),
      batteryPct: asNum(r.battery_pct, 60),
      tempC: asNum(r.temp_c, 30),
      warmupDay: asNum(r.warmup_day),
      warmupStage: asStr(r.warmup_stage, "birth_passive") as DeviceWarmupStage,
      dailyActionsUsed: deviceActionsForDay(
        asNum(r.daily_actions_used),
        asNum(r.daily_action_utc_day, currentDay),
        currentDay,
      ),
      dailyActionCap: asNum(r.daily_action_cap),
      leaseHolder: asOptStr(r.lease_holder),
      leaseExpiresAt: toIsoOrNull(r.lease_expires_at),
      status: asStr(r.status, "online") as DeviceStatus,
      lastSeenAt: toIso(r.last_seen_at),
    };
  }

  private mapChannelAccount(r: Row): ChannelAccount {
    const meta = toJsonObj(r.metadata);
    return {
      id: asStr(r.id),
      agentId: asStr(r.agent_id),
      deviceId: asOptStr(r.device_id),
      channel: (typeof meta["channel"] === "string"
        ? meta["channel"]
        : asStr(r.platform, "email")) as OutreachChannel,
      handle: asStr(r.handle),
      city: asStr(r.city) || (typeof meta["city"] === "string" ? meta["city"] : "nyc"),
      warmupDay: asNum(r.warmup_day),
      dailyOutreachCap: asNum(r.daily_post_cap, DEFAULT_DAILY_OUTREACH_CAP),
      sentToday: asNum(r.posts_today),
      status: channelStatusFromDb(asStr(r.status, "active")),
      createdAt: toIso(r.created_at),
    };
  }

  private mapHuman(r: Row): HumanPartnerRecord {
    const meta = toJsonObj(r.metadata);
    const rawRole = asStr(r.role, "applicant");
    const role = (
      rawRole === "event_activator"
        ? "street_worker"
        : rawRole === "printer" || rawRole === "community"
          ? "venue"
          : rawRole
    ) as HumanRole;
    return {
      id: asStr(r.id),
      handleOrEmailHmac: asStr(r.contact_key),
      contactEmail: asOptStr(r.contact_email),
      displayLabel: asStr(r.display_name),
      channel: (typeof meta["channel"] === "string"
        ? meta["channel"]
        : asStr(r.source_channel, "email")) as OutreachChannel,
      role,
      city: asStr(r.city, "nyc"),
      lowestAge: asOptNum(r.age_years),
      w9Verified: asBool(r.w9_verified),
      w9VerifiedAt: toIsoOrNull(r.w9_verified_at),
      stopped: asBool(r.stopped),
      banned: asBool(r.banned),
      stopReason: asOptStr(r.stop_reason),
      dailySendsToday: asNum(r.daily_sends_today),
      lastContactedAt: toIsoOrNull(r.last_contacted_at),
      createdAt: toIso(r.created_at),
    };
  }

  private mapTask(r: Row): MarketingTask {
    const meta = toJsonObj(r.metadata);
    const rawKind = asStr(r.task_kind, "street_fliering");
    const rawVendor = asStr(r.vendor_channel, "internal");
    return {
      id: asStr(r.id),
      campaignId: asStr(r.campaign_id),
      tier: asNum(r.tier, 1) as ImplementationTier,
      taskKind: (rawKind === "discovery" ? "digital_outreach" : rawKind) as TaskKind,
      city: asStr(r.city, "nyc"),
      desireLane: asOptStr(r.desire_lane),
      title: asStr(r.title),
      briefText: asStr(r.brief_text),
      vendorChannel: (rawVendor === "print_local" ? "print_api" : rawVendor) as VendorChannel,
      assigneeHumanId: asOptStr(r.human_id),
      assigneeAgeYears: asOptNum(r.worker_age_years),
      amountCents: asNum(r.amount_cents),
      qrBatchCode: asOptStr(r.qr_batch_code),
      dubShortUrl: asOptStr(r.short_url),
      payoutRail: payoutRailFromDb(asStr(r.payout_rail, "none"), meta),
      proofVerified: asBool(r.proof_verified),
      status:
        asStr(r.status, "drafted") === "payout_queued" &&
        meta["logicalStatus"] === "pending_settlement"
          ? "pending_settlement"
          : (asStr(r.status, "drafted") as TaskStatus),
      createdAt: toIso(r.created_at),
      paidAt: toIsoOrNull(r.paid_at),
    };
  }

  private mapProof(r: Row): ProofSubmission {
    const rawKind = asStr(r.proof_kind, "street_shift");
    return {
      id: asStr(r.id),
      taskId: asStr(r.task_id),
      proofKind: (rawKind === "agency_recap" ? "street_shift" : rawKind) as ProofKind,
      evidenceUrl: asOptStr(r.evidence_url),
      checkinMediaHashes: toStringArray(r.checkin_media_hashes),
      qrScansCount: asNum(r.qr_scans_count),
      verifiedSignupsCount: asNum(r.verified_signups_count),
      ftcDisclosed: asBool(r.ftc_disclosed),
      geoTimeValid: asBool(r.geo_time_valid),
      likenessReleaseOk: asBool(r.likeness_release_ok),
      verdict: asStr(r.verifier_verdict, "pending") as ProofVerdict,
      verifierNotes: asOptStr(r.verifier_notes),
      createdAt: toIso(r.created_at),
    };
  }

  private mapOutreach(r: Row): OutreachMessage {
    const rawStatus = asStr(r.status, "queued");
    const status = (
      rawStatus === "dry_run"
        ? "queued"
        : rawStatus
    ) as OutreachStatus;
    const rawDirection = asStr(r.direction, "outbound");
    const direction: OutreachDirection = rawDirection === "inbound" ? "inbound" : "outbound";
    return {
      id: asStr(r.id),
      campaignId: asStr(r.campaign_id),
      agentId: asStr(r.agent_id),
      humanId: asStr(r.human_id),
      channel: outreachDbToChannel(asStr(r.channel, "email"), asOptStr(r.template_id)),
      direction,
      tier: asNum(r.tier, 1) as ImplementationTier,
      subject: asOptStr(r.subject),
      gmailRecipient: asOptStr(r.gmail_recipient),
      gmailOpeningAt: toIsoOrNull(r.gmail_opening_at),
      bodySummary: asStr(r.body_text),
      leakCheckPass: asBool(r.leak_check_pass),
      status,
      externalRef: asOptStr(r.external_message_id),
      sentAt: toIsoOrNull(r.sent_at),
      createdAt: toIso(r.created_at),
    };
  }

  private mapAttribution(r: Row): AttributionEvent {
    const meta = toJsonObj(r.metadata);
    const colCount = asOptNum(r.count);
    const count =
      colCount !== null && colCount !== 1
        ? colCount
        : typeof meta["__count"] === "number"
          ? meta["__count"]
          : (colCount ?? 1);
    const qrNull = meta["__qrBatchNull"] === true;
    const cleanMeta = { ...meta };
    delete cleanMeta["__count"];
    delete cleanMeta["__qrBatchNull"];
    const rawApp = asStr(r.app_id, "ntwrk");
    return {
      id: asStr(r.id),
      campaignId: asStr(r.campaign_id),
      taskId: asOptStr(r.task_id),
      armId: asOptStr(r.arm_id),
      desireLane: asOptStr(r.desire_lane),
      qrBatchCode: qrNull ? null : asOptStr(r.qr_batch_code),
      eventKind: attributionKindFromDb(asStr(r.event_type, "qr_scan")),
      city: asStr(r.city, "nyc"),
      appId: (rawApp === "all" ? "ntwrk" : rawApp) as BrandAppId,
      count,
      metadata: cleanMeta,
      createdAt: toIso(r.created_at),
    };
  }

  private mapBudgetEntry(r: Row): BudgetEntry {
    return {
      id: asStr(r.id),
      campaignId: asStr(r.campaign_id),
      taskId: asOptStr(r.task_id),
      adapterId: asStr(r.adapter_id),
      tier: asNum(r.tier, 1) as ImplementationTier,
      amountCents: asNum(r.amount_cents),
      entryType: asStr(r.entry_type, "commit") as BudgetEntryType,
      fromReserve: asBool(r.from_reserve),
      idempotencyKey: asStr(r.idempotency_key),
      externalRef: asOptStr(r.external_ref),
      createdAt: toIso(r.created_at),
    };
  }

  private mapSlopCashHook(r: Row): SlopCashHook {
    return {
      id: asStr(r.id),
      taskId: asStr(r.task_id),
      repoSlug: asStr(r.repo_slug, DEFAULT_SLOP_CASH_REPO),
      issueNumber: asOptNum(r.issue_number),
      vaultChain: asStr(r.vault_chain, DEFAULT_SLOP_CASH_CHAIN) as SlopCashVaultChain,
      estimatedUsdcCents: asNum(r.estimated_usdc_cents),
      hookState: asStr(r.hook_state, "disabled_stub") as SlopCashHookState,
      externalTxHash: asOptStr(r.external_tx_hash),
      createdAt: toIso(r.created_at),
    };
  }

  private mapBanditArm(r: Row): BanditArm {
    return {
      id: asStr(r.id),
      campaignId: asStr(r.campaign_id),
      armKey: asStr(r.arm_key),
      label: asStr(r.label),
      track: asStr(r.track),
      desireLane: asOptStr(r.desire_lane),
      alpha: asNum(r.alpha, 1),
      beta: asNum(r.beta, 1),
      weight: asNum(r.weight, 0),
      spendCents: asNum(r.spend_cents),
      signups: asNum(r.signups),
      verifiedOutcomes: asNum(r.verified_outcomes),
      stopEvents: asNum(r.stop_events),
      totalContacts: asNum(r.total_contacts),
      status: asStr(r.status, "active") as BanditArmStatus,
      updatedAt: toIso(r.updated_at),
    };
  }

  private mapBdDeal(r: Row): BdDealRecord {
    return {
      id: asStr(r.id),
      campaignId: asStr(r.campaign_id),
      city: asStr(r.city, "nyc"),
      desireLane: asOptStr(r.desire_lane),
      venueName: asStr(r.venue_name),
      vertical: asStr(r.vertical, "all") as AppId,
      contactEmail: asOptStr(r.contact_email),
      businessPhone: asOptStr(r.business_phone),
      stage: asStr(r.stage, "prospect") as BdDealStage,
      offeredCents: asNum(r.offered_cents),
      phoneCallbackVerified: asBool(r.phone_callback_verified),
      contractHash: asOptStr(r.contract_hash),
      qrBatchId: asOptStr(r.qr_batch_id),
      notes: asOptStr(r.notes),
      auditDueAt: toIsoOrNull(r.audit_due_at),
      createdAt: toIso(r.created_at),
      updatedAt: toIso(r.updated_at),
    };
  }

  private mapQrBatch(r: Row): QrBatch {
    return {
      id: asStr(r.id),
      campaignId: asStr(r.campaign_id),
      city: asStr(r.city, "nyc"),
      batchCode: asStr(r.batch_code),
      destinationUrl: asStr(r.destination_url),
      dubLinkId: asOptStr(r.dub_link_id),
      printQty: asNum(r.print_qty),
      assignedToType: asOptStr(r.assigned_to_type) as QrBatchAssigneeType | null,
      assignedToId: asOptStr(r.assigned_to_id),
      scans: asNum(r.scans),
      verifiedSignups: asNum(r.verified_signups),
      createdAt: toIso(r.created_at),
    };
  }

  private mapVipProspect(r: Row): VipProspect {
    return {
      id: asStr(r.id),
      campaignId: asStr(r.campaign_id),
      city: asStr(r.city, "nyc"),
      desireLane: asOptStr(r.desire_lane),
      name: asStr(r.name),
      archetype: asStr(r.archetype),
      organization: asOptStr(r.organization),
      publicSource: asStr(r.public_source),
      sourceUrl: asOptStr(r.source_url),
      prestigeScore: asNum(r.prestige_score),
      contactEmail: asOptStr(r.contact_email),
      inviteDraft: asOptStr(r.invite_draft),
      status: asStr(r.status, "discovered") as VipProspectStatus,
      createdAt: toIso(r.created_at),
      updatedAt: toIso(r.updated_at),
    };
  }

  private mapVideoAsset(r: Row): VideoAssetRecord {
    return {
      id: asStr(r.id),
      campaignId: asStr(r.campaign_id),
      agentId: asOptStr(r.agent_id),
      desireLane: asOptStr(r.desire_lane),
      title: asStr(r.title),
      hook: asStr(r.hook),
      script: asStr(r.script),
      stage: asStr(r.stage, "trend") as VideoAssetStage,
      videoUrl: asOptStr(r.video_url),
      platform: asOptStr(r.platform),
      views: asNum(r.views),
      retention3sPct: asNum(r.retention_3s_pct),
      signups: asNum(r.signups),
      ftcDisclosed: asBool(r.ftc_disclosed),
      sponsored: r.sponsored === undefined || r.sponsored === null ? true : asBool(r.sponsored),
      createdAt: toIso(r.created_at),
      updatedAt: toIso(r.updated_at),
    };
  }

  private mapAntiFraudClaim(r: Row): AntiFraudClaim {
    return {
      id: asStr(r.id),
      campaignId: asStr(r.campaign_id),
      personKey: asStr(r.person_key),
      workerId: asOptStr(r.worker_id),
      taskId: asOptStr(r.task_id),
      phoneLineType: asStr(r.phone_line_type, "unknown") as PhoneLineType,
      mediaHash: asOptStr(r.media_hash),
      clusterId: asOptStr(r.cluster_id),
      vestingTier: asNum(r.vesting_tier, 1),
      amountCents: asNum(r.amount_cents),
      status: asStr(r.status, "vesting") as AntiFraudClaimStatus,
      reason: asOptStr(r.reason),
      createdAt: toIso(r.created_at),
    };
  }

  private mapLlmTrajectory(r: Row): LlmTrajectoryRecord {
    return {
      id: asStr(r.id),
      agentId: asOptStr(r.agent_id),
      campaignId: asOptStr(r.campaign_id),
      provider: asStr(r.provider),
      model: asStr(r.model),
      promptHash: asStr(r.prompt_hash),
      inputTokens: asNum(r.input_tokens),
      outputTokens: asNum(r.output_tokens),
      cached: asBool(r.cached),
      costMicros: asNum(r.cost_micros),
      latencyMs: asNum(r.latency_ms),
      status: asStr(r.status, "ok") as LlmTrajectoryStatus,
      failoverChain: asOptStr(r.failover_chain),
      leakBlocked: asBool(r.leak_blocked),
      createdAt: toIso(r.created_at),
    };
  }

  private mapContactSuppression(r: Row): ContactSuppressionRecord {
    return {
      contactHash: asStr(r.contact_hash),
      reason: asStr(r.reason),
      sourceChannel: asStr(r.source_channel, "marketing"),
      isMinor: asBool(r.is_minor),
      suppressedAt: toIso(r.suppressed_at),
    };
  }

  private mapCityPackOverride(r: Row): CityPackOverride {
    return {
      code: asStr(r.code),
      stage: normalizeCityLaunchStage(asStr(r.stage, "researching")),
      config: toJsonObj(r.config),
      updatedAt: toIso(r.updated_at),
    };
  }

  private mapOperatorAudit(r: Row): OperatorAuditEntry {
    return {
      id: asStr(r.id),
      actor: asStr(r.actor, "operator"),
      action: asStr(r.action),
      targetType: asOptStr(r.target_type),
      targetId: asOptStr(r.target_id),
      detail: toJsonObj(r.detail),
      createdAt: toIso(r.created_at),
    };
  }

  async createCampaign(input: CreateCampaignInput): Promise<Campaign> {
    const id = input.id ?? this.idGen();
    const now = new Date(this.clock.now());
    const rows = await this.sql`
      insert into marketing.campaigns (
        id, slug, name, city, app_id, desire_lane, risk_zone, risk_dial,
        monthly_budget_cents, daily_cap_cents, max_task_cents,
        billing_armed, slop_cash_enabled, status, created_at, updated_at
      ) values (
        ${id}, ${input.slug}, ${input.name}, ${input.city ?? "nyc"}, ${input.appId},
        ${input.desireLane ?? null},
        ${input.riskZone ?? "zone_2_amber"}, ${input.riskDial ?? "conservative"},
        ${input.monthlyBudgetCents ?? DEFAULT_MONTHLY_BUDGET_CENTS},
        ${input.dailyCapCents ?? DEFAULT_DAILY_CAP_CENTS},
        ${input.maxTaskCents ?? DEFAULT_MAX_TASK_CENTS},
        ${input.billingArmed ?? false}, ${input.slopCashEnabled ?? false},
        ${input.status ?? "active"}, ${now}, ${now}
      ) returning *
    `;
    return this.mapCampaign(firstRow(rows)!, 0);
  }

  async getCampaign(id: string): Promise<Campaign | null> {
    const rows = await this.sql`select * from marketing.campaigns where id = ${id}`;
    const r = firstRow(rows);
    if (!r) return null;
    const daily = await this.dailySpentForCampaign(this.sql, id, toJsonObj(r.metadata));
    return this.mapCampaign(r, daily);
  }

  async getCampaignBySlug(slug: string): Promise<Campaign | null> {
    const rows = await this.sql`select * from marketing.campaigns where slug = ${slug}`;
    const r = firstRow(rows);
    if (!r) return null;
    const daily = await this.dailySpentForCampaign(this.sql, asStr(r.id), toJsonObj(r.metadata));
    return this.mapCampaign(r, daily);
  }

  async listCampaigns(
    filter?: { city?: string; appId?: AppId; status?: Campaign["status"] } & PaginationFilter,
  ): Promise<Campaign[]> {
    const { limit, offset } = normalizePagination(filter);
    const dayStart = new Date(utcDayStartIso(this.clock));
    // C-08: Eliminate N+1 dailySpentForCampaign via single LEFT JOIN LATERAL + SQL WHERE + pagination.
    const rows = await this.sql`
      select c.*,
        (greatest(0, coalesce(d.activity, 0)) + coalesce(fiat.held, 0))::int as computed_daily_spent_cents
      from marketing.campaigns c
      left join lateral (
        select sum(bl.delta_cents) as activity
        from marketing.budget_daily_activity bl
        where bl.campaign_id = c.id
          and bl.window_at >= greatest(
            ${dayStart},
            coalesce((c.metadata->>'dailyResetAt')::timestamptz, ${dayStart})
          )
      ) d on true
      left join marketing.fiat_payout_holds fiat on fiat.campaign_id = c.id
      where (${filter?.city ?? null}::text is null or c.city = ${filter?.city ?? null})
        and (${filter?.appId ?? null}::text is null or c.app_id = ${filter?.appId ?? null})
        and (${filter?.status ?? null}::text is null or c.status = ${filter?.status ?? null})
      order by c.created_at desc
      limit ${limit} offset ${offset}
    `;
    return allRows(rows).map((r) => this.mapCampaign(r));
  }

  async updateCampaign(id: string, patch: UpdateCampaignInput): Promise<Campaign> {
    return this.sql.begin(async (tx) => {
      const existingRows = await tx`select * from marketing.campaigns where id = ${id} for update`;
      const existingRow = firstRow(existingRows);
      if (!existingRow) throw new Error(`Campaign not found: ${id}`);
      const existing = this.mapCampaign(existingRow);

      const nextMonthly =
        patch.monthlyBudgetCents !== undefined
          ? patch.monthlyBudgetCents
          : existing.monthlyBudgetCents;
      const nextMaxTask =
        patch.maxTaskCents !== undefined
          ? patch.maxTaskCents
          : patch.perTaskCapCents !== undefined
            ? patch.perTaskCapCents
            : existing.maxTaskCents;
      if (existing.reservedCents + existing.spentCents > nextMonthly) {
        throw new PolicyViolationError(
          "BUDGET_CAP_EXCEEDED",
          "inv_budget_never_exceeded",
          "Cannot lower monthly budget below reserved + spent.",
        );
      }

      const now = new Date(this.clock.now());
      const nextMeta =
        patch.notes !== undefined
          ? JSON.stringify({ ...toJsonObj(existingRow.metadata), notes: patch.notes })
          : null;

      // C-07: strict mutable allowlist — never updates spent_cents or reserved_cents.
      const updatedRows = await tx`
        update marketing.campaigns set
          name = ${patch.name ?? existing.name},
          city = ${patch.city ?? existing.city},
          desire_lane = ${patch.desireLane !== undefined ? patch.desireLane : (existing.desireLane ?? null)},
          risk_zone = ${patch.riskZone ?? existing.riskZone},
          risk_dial = ${patch.riskDial ?? existing.riskDial},
          monthly_budget_cents = ${nextMonthly},
          daily_cap_cents = ${patch.dailyCapCents ?? existing.dailyCapCents},
          max_task_cents = ${nextMaxTask},
          billing_armed = ${patch.billingArmed ?? existing.billingArmed},
          slop_cash_enabled = ${patch.slopCashEnabled ?? existing.slopCashEnabled},
          status = ${patch.status ?? existing.status},
          metadata = coalesce(${nextMeta}::text::jsonb, metadata),
          updated_at = ${now}
        where id = ${id}
        returning *
      `;
      const r = firstRow(updatedRows)!;
      const daily = await this.dailySpentForCampaign(tx, id, toJsonObj(r.metadata));
      return this.mapCampaign(r, daily);
    });
  }

  setRiskDial(id: string, riskDial: RiskDial, billingArmed?: boolean): Promise<Campaign> {
    return this.updateCampaign(id, {
      riskDial,
      ...(billingArmed !== undefined ? { billingArmed } : {}),
    });
  }

  async upsertAgent(input: UpsertAgentInput): Promise<MarketingAgent> {
    const now = new Date(this.clock.now());
    const id = input.id ?? this.idGen();
    const hasFailover = input.failoverProvider !== undefined;
    const hasAuthMode = input.authMode !== undefined;
    const hasSessionRef = input.sessionRef !== undefined;
    const hasSessionHealthy = input.sessionHealthy !== undefined;
    const hasDailyTurnCap = input.dailyTurnCap !== undefined;
    const hasTurnsUsed = input.turnsUsedToday !== undefined;
    const hasCooldown = input.cooldownUntil !== undefined;
    const hasStatus = input.status !== undefined;

    const rows = await this.sql`
      insert into marketing.agents (
        id, persona_id, display_name, app_id, provider, failover_provider,
        auth_mode, session_ref, session_healthy, daily_turn_cap,
        turns_used_today, cooldown_until, status, created_at, updated_at
      ) values (
        ${id}, ${input.personaId}, ${input.displayName}, ${input.appId},
        ${input.provider}, ${input.failoverProvider ?? null},
        ${input.authMode ?? "cli"}, ${input.sessionRef ?? ""},
        ${input.sessionHealthy ?? true}, ${input.dailyTurnCap ?? DEFAULT_DAILY_TURN_CAP},
        ${input.turnsUsedToday ?? 0},
        ${input.cooldownUntil ? new Date(input.cooldownUntil) : null},
        ${input.status ?? "idle"}, ${now}, ${now}
      )
      on conflict (persona_id) do update set
        display_name = excluded.display_name,
        app_id = excluded.app_id,
        provider = excluded.provider,
        failover_provider = case when ${hasFailover} then excluded.failover_provider else marketing.agents.failover_provider end,
        auth_mode = case when ${hasAuthMode} then excluded.auth_mode else marketing.agents.auth_mode end,
        session_ref = case when ${hasSessionRef} then excluded.session_ref else marketing.agents.session_ref end,
        session_healthy = case when ${hasSessionHealthy} then excluded.session_healthy else marketing.agents.session_healthy end,
        daily_turn_cap = case when ${hasDailyTurnCap} then excluded.daily_turn_cap else marketing.agents.daily_turn_cap end,
        turns_used_today = case when ${hasTurnsUsed} then excluded.turns_used_today else marketing.agents.turns_used_today end,
        cooldown_until = case when ${hasCooldown} then excluded.cooldown_until else marketing.agents.cooldown_until end,
        status = case when ${hasStatus} then excluded.status else marketing.agents.status end,
        updated_at = excluded.updated_at
      returning *
    `;
    return this.mapAgent(firstRow(rows)!);
  }

  async getAgent(id: string): Promise<MarketingAgent | null> {
    const rows = await this.sql`select * from marketing.agents where id = ${id}`;
    const r = firstRow(rows);
    return r ? this.mapAgent(r) : null;
  }

  async getAgentByPersona(personaId: PersonaId): Promise<MarketingAgent | null> {
    const rows = await this.sql`select * from marketing.agents where persona_id = ${personaId}`;
    const r = firstRow(rows);
    return r ? this.mapAgent(r) : null;
  }

  async listAgents(filter?: PaginationFilter): Promise<MarketingAgent[]> {
    const { limit, offset } = normalizePagination(filter);
    const rows = await this.sql`
      select * from marketing.agents
      order by persona_id
      limit ${limit} offset ${offset}
    `;
    return allRows(rows).map((r) => this.mapAgent(r));
  }

  async updateAgent(
    id: string,
    patch: Partial<Omit<MarketingAgent, "id" | "personaId">>,
  ): Promise<MarketingAgent> {
    return this.sql.begin(async (tx) => {
      const existingRows = await tx`select * from marketing.agents where id = ${id} for update`;
      const existingRow = firstRow(existingRows);
      if (!existingRow) throw new Error(`Agent not found: ${id}`);
      const existing = this.mapAgent(existingRow);
      const now = new Date(this.clock.now());
      const nextCooldown =
        patch.cooldownUntil !== undefined ? patch.cooldownUntil : existing.cooldownUntil;
      const updatedRows = await tx`
        update marketing.agents set
          display_name = ${patch.displayName ?? existing.displayName},
          app_id = ${patch.appId ?? existing.appId},
          provider = ${patch.provider ?? existing.provider},
          failover_provider = ${patch.failoverProvider !== undefined ? patch.failoverProvider : existing.failoverProvider},
          auth_mode = ${patch.authMode ?? existing.authMode},
          session_ref = ${patch.sessionRef ?? existing.sessionRef},
          session_healthy = ${patch.sessionHealthy ?? existing.sessionHealthy},
          daily_turn_cap = ${patch.dailyTurnCap ?? existing.dailyTurnCap},
          turns_used_today = ${patch.turnsUsedToday ?? existing.turnsUsedToday},
          cooldown_until = ${nextCooldown ? new Date(nextCooldown) : null},
          status = ${patch.status ?? existing.status},
          updated_at = ${now}
        where id = ${id}
        returning *
      `;
      return this.mapAgent(firstRow(updatedRows)!);
    });
  }

  async consumeAgentTurn(input: ConsumeAgentTurnInput): Promise<ConsumeAgentTurnResult> {
    return this.sql.begin(async (tx) => {
      const agentRows = await tx`select * from marketing.agents where id = ${input.agentId} for update`;
      const ar = firstRow(agentRows);
      if (!ar) throw new Error(`Agent not found: ${input.agentId}`);
      const agent = this.mapAgent(ar);

      let lockdown = Boolean(input.lockdown);
      if (input.campaignId) {
        const cr = firstRow(
          await tx`select risk_dial from marketing.campaigns where id = ${input.campaignId}`,
        );
        if (asStr(cr?.risk_dial) === "lockdown") lockdown = true;
      }

      let targetStopped = Boolean(input.targetStopped);
      if (input.targetHumanId) {
        const hr = firstRow(
          await tx`select stopped, banned, phone_hash from marketing.humans where id = ${input.targetHumanId}`,
        );
        if (hr && (asBool(hr.stopped) || asBool(hr.banned))) targetStopped = true;
        const phoneHash = asOptStr(hr?.phone_hash);
        if (!targetStopped && phoneHash && (await isGloballySuppressedPhoneHash(tx, phoneHash))) {
          targetStopped = true;
        }
      }

      const nowMs = this.clock.now();
      const decision = evaluateAgentTurnPolicy({
        agent,
        nowMs,
        targetStopped,
        lockdown,
      });

      if (!decision.allowed) {
        return { allowed: false, agent, reason: decision.reason };
      }

      const updatedRows = await tx`
        update marketing.agents
        set turns_used_today = turns_used_today + 1, updated_at = ${new Date(nowMs)}
        where id = ${input.agentId}
        returning *
      `;
      return { allowed: true, agent: this.mapAgent(firstRow(updatedRows)!) };
    });
  }

  recordAgentTurn(input: ConsumeAgentTurnInput): Promise<ConsumeAgentTurnResult> {
    return this.consumeAgentTurn(input);
  }

  async upsertDevice(input: UpsertDeviceInput): Promise<DeviceNode> {
    const now = new Date(this.clock.now());
    const currentDay = deviceActionUtcDay(now.getTime());
    const id = input.id ?? this.idGen();
    const warmupDay = input.warmupDay ?? 1;
    const preserve = Boolean(input.preserveCounters);

    const hasHostMachine = input.hostMachine !== undefined;
    const updateAssignedPersona = !preserve && input.assignedPersona !== undefined;
    const updateSimCarrier = !preserve && input.simCarrier !== undefined;
    const updateBattery = !preserve && input.batteryPct !== undefined;
    const updateTemp = !preserve && input.tempC !== undefined;
    const updateWarmup = !preserve && input.warmupDay !== undefined;
    const updateWarmupStage = !preserve && (input.warmupStage !== undefined || input.warmupDay !== undefined);
    const updateActionsUsed = !preserve && input.dailyActionsUsed !== undefined;
    const updateActionCap = !preserve && (input.dailyActionCap !== undefined || input.warmupDay !== undefined);
    const updateLeaseHolder = !preserve && input.leaseHolder !== undefined;
    const updateLeaseExpires = !preserve && input.leaseExpiresAt !== undefined;
    const updateStatus = !preserve && input.status !== undefined;
    const bringOfflineOnline = preserve && input.status === "online";

    const rows = await this.sql`
      insert into marketing.devices (
        id, label, platform, host_machine, serial_or_udid, assigned_persona,
        sim_carrier, battery_pct, temp_c, warmup_day, warmup_stage,
        daily_actions_used, daily_action_utc_day, daily_action_cap, lease_holder, lease_expires_at,
        status, last_seen_at, created_at
      ) values (
        ${id}, ${input.label}, ${input.platform}, ${input.hostMachine ?? "local-macbook"},
        ${input.serialOrUdid}, ${input.assignedPersona ?? null}, ${input.simCarrier ?? null},
        ${input.batteryPct ?? 60}, ${input.tempC ?? 30}, ${warmupDay},
        ${input.warmupStage ?? deriveWarmupStage(warmupDay)},
        ${input.dailyActionsUsed ?? 0}, ${currentDay},
        ${input.dailyActionCap ?? warmupDailyCap(warmupDay)},
        ${input.leaseHolder ?? null},
        ${input.leaseExpiresAt ? new Date(input.leaseExpiresAt) : null},
        ${input.status ?? "online"}, ${now}, ${now}
      )
      on conflict (serial_or_udid) do update set
        label = excluded.label,
        platform = excluded.platform,
        host_machine = case when ${hasHostMachine} then excluded.host_machine else marketing.devices.host_machine end,
        assigned_persona = case when ${updateAssignedPersona} then excluded.assigned_persona else marketing.devices.assigned_persona end,
        sim_carrier = case when ${updateSimCarrier} then excluded.sim_carrier else marketing.devices.sim_carrier end,
        battery_pct = case when ${updateBattery} then excluded.battery_pct else marketing.devices.battery_pct end,
        temp_c = case when ${updateTemp} then excluded.temp_c else marketing.devices.temp_c end,
        warmup_day = case when ${updateWarmup} then excluded.warmup_day else marketing.devices.warmup_day end,
        warmup_stage = case when ${updateWarmupStage} then excluded.warmup_stage else marketing.devices.warmup_stage end,
        daily_actions_used = case
          when ${updateActionsUsed} and excluded.daily_action_utc_day >= marketing.devices.daily_action_utc_day
          then excluded.daily_actions_used else marketing.devices.daily_actions_used end,
        daily_action_utc_day = case
          when ${updateActionsUsed} then greatest(excluded.daily_action_utc_day, marketing.devices.daily_action_utc_day)
          else marketing.devices.daily_action_utc_day end,
        daily_action_cap = case when ${updateActionCap} then excluded.daily_action_cap else marketing.devices.daily_action_cap end,
        lease_holder = case when ${updateLeaseHolder} then excluded.lease_holder else marketing.devices.lease_holder end,
        lease_expires_at = case when ${updateLeaseExpires} then excluded.lease_expires_at else marketing.devices.lease_expires_at end,
        status = case
          when ${updateStatus} then excluded.status
          when ${bringOfflineOnline} and marketing.devices.status = 'offline' then 'online'
          else marketing.devices.status
        end,
        last_seen_at = excluded.last_seen_at
      returning *
    `;
    return this.mapDevice(firstRow(rows)!);
  }

  async getDevice(id: string): Promise<DeviceNode | null> {
    const rows = await this.sql`select * from marketing.devices where id = ${id}`;
    const r = firstRow(rows);
    return r ? this.mapDevice(r) : null;
  }

  async listDevices(filter?: PaginationFilter): Promise<DeviceNode[]> {
    const { limit, offset } = normalizePagination(filter);
    const rows = await this.sql`
      select * from marketing.devices
      order by label
      limit ${limit} offset ${offset}
    `;
    const currentDay = deviceActionUtcDay(this.clock.now());
    return allRows(rows).map((r) => this.mapDevice(r, currentDay));
  }

  async updateDeviceTelemetry(id: string, update: DeviceTelemetryUpdate): Promise<DeviceNode> {
    return this.sql.begin(async (tx) => {
      const dr = firstRow(await tx`select * from marketing.devices where id = ${id} for update`);
      if (!dr) throw new Error(`Device not found: ${id}`);
      const existing = this.mapDevice(dr);
      const warmupDay = update.warmupDay ?? existing.warmupDay;
      const nowMs = this.clock.now();
      const hasActiveLease =
        existing.leaseHolder !== null &&
        (existing.leaseExpiresAt === null || Date.parse(existing.leaseExpiresAt) > nowMs);
      const requestedStatus = update.status ?? existing.status;
      const nextStatus =
        update.status === "offline" || update.status === "needs_takeover"
          ? update.status
          : deriveDeviceTelemetryStatus(
              requestedStatus !== "offline",
              update.batteryPct,
              update.tempC,
              requestedStatus,
              hasActiveLease,
            );
      const rows = await tx`
        update marketing.devices set
          battery_pct = ${update.batteryPct},
          temp_c = ${update.tempC},
          warmup_day = ${warmupDay},
          warmup_stage = ${deriveWarmupStage(warmupDay)},
          daily_action_cap = ${warmupDailyCap(warmupDay)},
          status = ${nextStatus},
          last_seen_at = ${new Date(nowMs)}
        where id = ${id}
        returning *
      `;
      return this.mapDevice(firstRow(rows)!);
    });
  }

  async acquireDeviceLease(
    id: string,
    leaseHolder: string,
    ttlMs: number,
    opts: { lockdown?: boolean; targetStopped?: boolean } = {},
  ): Promise<DeviceNode> {
    return this.sql.begin(async (tx) => {
      const dr = firstRow(await tx`select * from marketing.devices where id = ${id} for update`);
      if (!dr) throw new Error(`Device not found: ${id}`);
      const nowMs = this.clock.now();
      const boundedTtlMs = ttlMs <= 0 ? 0 : Math.min(Math.max(1_000, Math.round(ttlMs)), deviceLeaseMaxSeconds * 1_000);
      const leaseSeconds = boundedTtlMs <= 0 ? 0 : Math.ceil(boundedTtlMs / 1_000);
      const currentDay = deviceActionUtcDay(nowMs);
      const device = this.mapDevice(dr, currentDay);
      const decision = evaluateDeviceActionPolicy({
        device,
        leaseHolder,
        nowMs,
        lockdown: Boolean(opts.lockdown),
        targetStopped: Boolean(opts.targetStopped),
        leaseSeconds,
      });
      if (!decision.allowed) {
        throw new PolicyViolationError(
          "DEVICE_LEASE_DENIED",
          "inv_device_safety_envelope",
          `Cannot lease device ${device.label}: ${decision.reason ?? "safety envelope or lease exclusion failed"}.`,
        );
      }

      const rows = await tx`
        update marketing.devices set
          lease_holder = ${leaseHolder},
          lease_expires_at = ${new Date(nowMs + boundedTtlMs)},
          status = 'leased',
          last_seen_at = ${new Date(nowMs)}
        where id = ${id}
        returning *
      `;
      return this.mapDevice(firstRow(rows)!, currentDay);
    });
  }

  async releaseDeviceLease(id: string, leaseHolder?: string): Promise<DeviceNode> {
    return this.sql.begin(async (tx) => {
      const dr = firstRow(await tx`select * from marketing.devices where id = ${id} for update`);
      if (!dr) throw new Error(`Device not found: ${id}`);
      const device = this.mapDevice(dr);
      if (leaseHolder && isDeviceLeaseHeldByOther(device, leaseHolder, this.clock.now())) {
        throw new PolicyViolationError(
          "LEASE_OWNER_MISMATCH",
          "inv_device_safety_envelope",
          `Device ${device.label} is leased by ${device.leaseHolder}, not ${leaseHolder}.`,
        );
      }
      const nextStatus: DeviceStatus = device.status === "leased" ? "online" : device.status;
      const rows = await tx`
        update marketing.devices set
          lease_holder = null,
          lease_expires_at = null,
          status = ${nextStatus},
          last_seen_at = ${new Date(this.clock.now())}
        where id = ${id}
        returning *
      `;
      return this.mapDevice(firstRow(rows)!);
    });
  }

  async sweepExpiredDeviceLeases(): Promise<number> {
    const now = new Date(this.clock.now());
    const rows = await this.sql`
      update marketing.devices set
        lease_holder = null,
        lease_expires_at = null,
        status = case when status = 'leased' then 'online' else status end
      where lease_holder is not null
        and lease_expires_at is not null
        and lease_expires_at <= ${now}
      returning id
    `;
    return allRows(rows).length;
  }

  async recordDeviceAction(input: RecordDeviceActionInput): Promise<DeviceActionReceipt> {
    return this.sql.begin(async (tx) => {
      const dr = firstRow(
        await tx`select * from marketing.devices where id = ${input.deviceId} for update`,
      );
      if (!dr) throw new Error(`Device not found: ${input.deviceId}`);
      let targetStopped = Boolean(input.targetStopped);
      if (input.targetHumanId) {
        const hr = firstRow(
          await tx`select stopped, banned, phone_hash from marketing.humans where id = ${input.targetHumanId}`,
        );
        if (hr && (asBool(hr.stopped) || asBool(hr.banned))) targetStopped = true;
        const phoneHash = asOptStr(hr?.phone_hash);
        if (!targetStopped && phoneHash && (await isGloballySuppressedPhoneHash(tx, phoneHash))) {
          targetStopped = true;
        }
      }

      const nowMs = this.clock.now();
      const currentDay = deviceActionUtcDay(nowMs);
      const device = this.mapDevice(dr, currentDay);
      const measuredDevice = { ...device, ...input.telemetry };
      const decision = evaluateDeviceActionPolicy({
        device: measuredDevice,
        leaseHolder: input.leaseHolder,
        nowMs,
        lockdown: Boolean(input.lockdown),
        targetStopped,
        challengeDetected: input.challengeDetected,
      });

      if (!decision.allowed) {
        if (input.challengeDetected && device.status !== "needs_takeover") {
          const updatedRows = await tx`
            update marketing.devices set
              status = 'needs_takeover',
              last_seen_at = ${new Date(nowMs)}
            where id = ${input.deviceId}
            returning *
          `;
          return {
            allowed: false,
            device: this.mapDevice(firstRow(updatedRows)!, currentDay),
            reason: decision.reason,
          };
        }
        return { allowed: false, device, reason: decision.reason };
      }

      const rows = await tx`
        update marketing.devices set
          battery_pct = ${measuredDevice.batteryPct},
          temp_c = ${measuredDevice.tempC},
          daily_actions_used = ${device.dailyActionsUsed + 1},
          daily_action_utc_day = greatest(daily_action_utc_day, ${currentDay}),
          daily_action_cap = ${warmupDailyCap(device.warmupDay)},
          last_seen_at = ${new Date(nowMs)}
        where id = ${input.deviceId}
        returning *
      `;
      return { allowed: true, device: this.mapDevice(firstRow(rows)!, currentDay) };
    });
  }

  async upsertChannelAccount(input: UpsertChannelAccountInput): Promise<ChannelAccount> {
    const now = new Date(this.clock.now());
    const id = input.id ?? this.idGen();
    const hasDeviceId = input.deviceId !== undefined;
    const hasAppId = input.appId !== undefined;
    const hasCity = input.city !== undefined;
    const hasWarmupDay = input.warmupDay !== undefined;
    const hasDailyCap = input.dailyOutreachCap !== undefined;
    const hasSentToday = input.sentToday !== undefined;
    const hasStatus = input.status !== undefined;
    const meta = JSON.stringify({ channel: input.channel, ...(hasCity ? { city: input.city } : {}) });
    const rows = await this.sql`
      insert into marketing.channels_and_accounts (
        id, agent_id, device_id, app_id, platform, handle, city, warmup_day,
        daily_post_cap, posts_today, status, metadata, created_at, updated_at
      ) values (
        ${id}, ${input.agentId}, ${input.deviceId ?? null}, ${input.appId ?? "all"},
        ${input.channel}, ${input.handle}, ${input.city ?? "nyc"},
        ${input.warmupDay ?? 0}, ${input.dailyOutreachCap ?? DEFAULT_DAILY_OUTREACH_CAP},
        ${input.sentToday ?? 0}, ${input.status ?? "active"},
        ${meta}::text::jsonb, ${now}, ${now}
      )
      on conflict (platform, handle) do update set
        agent_id = excluded.agent_id,
        device_id = case when ${hasDeviceId} then excluded.device_id else marketing.channels_and_accounts.device_id end,
        app_id = case when ${hasAppId} then excluded.app_id else marketing.channels_and_accounts.app_id end,
        city = case when ${hasCity} then excluded.city else marketing.channels_and_accounts.city end,
        warmup_day = case when ${hasWarmupDay} then excluded.warmup_day else marketing.channels_and_accounts.warmup_day end,
        daily_post_cap = case when ${hasDailyCap} then excluded.daily_post_cap else marketing.channels_and_accounts.daily_post_cap end,
        posts_today = case when ${hasSentToday} then excluded.posts_today else marketing.channels_and_accounts.posts_today end,
        status = case when ${hasStatus} then excluded.status else marketing.channels_and_accounts.status end,
        metadata = marketing.channels_and_accounts.metadata || excluded.metadata,
        updated_at = excluded.updated_at
      returning *
    `;
    return this.mapChannelAccount(firstRow(rows)!);
  }

  async getChannelAccount(id: string): Promise<ChannelAccount | null> {
    const rows = await this.sql`select * from marketing.channels_and_accounts where id = ${id}`;
    const r = firstRow(rows);
    return r ? this.mapChannelAccount(r) : null;
  }

  async listChannelAccounts(
    filter?: { agentId?: string; channel?: OutreachChannel } & PaginationFilter,
  ): Promise<ChannelAccount[]> {
    const { limit, offset } = normalizePagination(filter);
    const rows = await this.sql`
      select * from marketing.channels_and_accounts
      where (${filter?.agentId ?? null}::text is null or agent_id = ${filter?.agentId ?? null})
        and (${filter?.channel ?? null}::text is null or platform = ${filter?.channel ?? null} or metadata->>'channel' = ${filter?.channel ?? null})
      order by created_at desc
      limit ${limit} offset ${offset}
    `;
    return allRows(rows).map((r) => this.mapChannelAccount(r));
  }

  async upsertHuman(input: UpsertHumanInput): Promise<HumanPartnerRecord> {
    const now = new Date(this.clock.now());
    const id = input.id ?? this.idGen();
    const incomingAge = validPersistableAge(input.lowestAge);
    const unstop = input.unstop === true;
    const incomingStopped = unstop ? false : Boolean(input.stopped);
    const incomingBanned = Boolean(input.banned);
    const hasCity = input.city !== undefined;
    const hasContactEmail = input.contactEmail !== undefined;
    const hasDailySends = input.dailySendsToday !== undefined;
    const hasLastContactedAt = input.lastContactedAt !== undefined;
    const hasStopReason = input.stopReason !== undefined;
    const hasW9Verified = input.w9Verified !== undefined;
    const incomingW9Verified = Boolean(input.w9Verified);
    const incomingW9VerifiedAt =
      input.w9VerifiedAt !== undefined
        ? (input.w9VerifiedAt ? new Date(input.w9VerifiedAt) : null)
        : incomingW9Verified
          ? now
          : null;
    const phoneHash = resolveHumanPhoneHash(input, this.hashKey);
    const platformHash = input.phoneE164 ? platformPhoneHash(input.phoneE164, this.hashKey ?? process.env.PLATFORM_HASH_KEY) : null;
    const meta = JSON.stringify({ channel: input.channel });

    // C-04: Atomic SQL ON CONFLICT preserves youngest age reading and STOP/ban fence.
    const rows = await this.sql`
      insert into marketing.humans (
        id, contact_key, contact_email, display_name, role, source_channel, city, phone_hash, platform_phone_hash,
        age_years, age_verified, w9_verified, w9_verified_at, stopped, stopped_at, stop_reason, banned,
        daily_sends_today, last_contacted_at, metadata, created_at, updated_at
      ) values (
        ${id}, ${input.handleOrEmailHmac}, ${input.contactEmail ?? null}, ${input.displayLabel},
        ${input.role}, ${input.channel}, ${input.city ?? "nyc"}, ${phoneHash}, ${platformHash},
        ${incomingAge}, ${isAdultReading(incomingAge)},
        ${incomingW9Verified}, ${incomingW9VerifiedAt},
        ${incomingStopped}, ${incomingStopped ? now : null}, ${unstop ? null : (input.stopReason ?? null)}, ${incomingBanned},
        ${input.dailySendsToday ?? 0},
        ${input.lastContactedAt ? new Date(input.lastContactedAt) : null},
        ${meta}::text::jsonb, ${now}, ${now}
      )
      on conflict (contact_key) do update set
        contact_email = case when ${hasContactEmail} then excluded.contact_email else marketing.humans.contact_email end,
        display_name = excluded.display_name,
        role = excluded.role,
        city = case when ${hasCity} then excluded.city else marketing.humans.city end,
        phone_hash = coalesce(excluded.phone_hash, marketing.humans.phone_hash),
        platform_phone_hash = case
          when excluded.platform_phone_hash is not null then excluded.platform_phone_hash
          when excluded.phone_hash is not null and excluded.phone_hash is distinct from marketing.humans.phone_hash then null
          else marketing.humans.platform_phone_hash
        end,
        age_years = case
          when marketing.humans.age_years is null then excluded.age_years
          when excluded.age_years is null then marketing.humans.age_years
          else least(marketing.humans.age_years, excluded.age_years)
        end,
        age_verified = coalesce(
          case
            when marketing.humans.age_years is null then excluded.age_years
            when excluded.age_years is null then marketing.humans.age_years
            else least(marketing.humans.age_years, excluded.age_years)
          end between 18 and 120,
          false
        ),
        w9_verified = case
          when ${hasW9Verified} then excluded.w9_verified
          else marketing.humans.w9_verified
        end,
        w9_verified_at = case
          when ${hasW9Verified} and excluded.w9_verified then coalesce(excluded.w9_verified_at, marketing.humans.w9_verified_at, ${now})
          when ${hasW9Verified} and not excluded.w9_verified then null
          else marketing.humans.w9_verified_at
        end,
        stopped = case
          when ${unstop} then false
          else (marketing.humans.stopped or excluded.stopped)
        end,
        stopped_at = case
          when ${unstop} then null
          when excluded.stopped and marketing.humans.stopped_at is null then ${now}
          else marketing.humans.stopped_at
        end,
        stop_reason = case
          when ${unstop} then null
          when ${hasStopReason} then excluded.stop_reason
          else marketing.humans.stop_reason
        end,
        banned = (marketing.humans.banned or excluded.banned),
        daily_sends_today = case
          when ${hasDailySends} then excluded.daily_sends_today
          else marketing.humans.daily_sends_today
        end,
        last_contacted_at = case
          when ${hasLastContactedAt} then excluded.last_contacted_at
          else marketing.humans.last_contacted_at
        end,
        metadata = marketing.humans.metadata || excluded.metadata,
        updated_at = excluded.updated_at
      returning *
    `;
    return this.mapHuman(firstRow(rows)!);
  }

  async getHuman(id: string, sql = this.sql): Promise<HumanPartner | null> {
    const rows = await sql`select * from marketing.humans where id = ${id}`;
    const r = firstRow(rows);
    return r ? this.mapHuman(r) : null;
  }

  async getHumanByHmac(handleOrEmailHmac: string): Promise<HumanPartner | null> {
    const rows = await this.sql`select * from marketing.humans where contact_key = ${handleOrEmailHmac}`;
    const r = firstRow(rows);
    return r ? this.mapHuman(r) : null;
  }

  async getHumanPhoneHash(id: string): Promise<string | null> {
    const rows = await this.sql`select phone_hash from marketing.humans where id = ${id}`;
    const r = firstRow(rows);
    return r ? asOptStr(r.phone_hash) : null;
  }

  async getHumanPlatformPhoneHash(id: string): Promise<string | null> {
    const rows = await this.sql`select platform_phone_hash from marketing.humans where id = ${id}`;
    return asOptStr(firstRow(rows)?.platform_phone_hash);
  }

  async listPlatformPhoneHashesForEmail(normalizedEmail: string): Promise<readonly string[]> {
    const rows = await this.sql<{ platform_phone_hash: string }[]>`
      select distinct platform_phone_hash
      from marketing.humans
      where lower(btrim(contact_email)) = ${normalizedEmail}
        and platform_phone_hash is not null
      order by platform_phone_hash
    `;
    return rows.map(row => row.platform_phone_hash);
  }

  async hasKnownContactEmails(emails: readonly string[]): Promise<Set<string>> {
    const normalized = [...new Set(emails.map((e) => e.trim().toLowerCase()).filter(Boolean))];
    if (normalized.length === 0) return new Set();
    const rows = await this.sql<{ email: string }[]>`
      select distinct lower(btrim(contact_email)) as email
      from marketing.humans
      where contact_email is not null and lower(btrim(contact_email)) = any(${normalized}::text[])
      union
      select distinct lower(btrim(contact_email)) as email
      from marketing.vip_prospects
      where contact_email is not null and lower(btrim(contact_email)) = any(${normalized}::text[])
      union
      select distinct lower(btrim(contact_email)) as email
      from marketing.bd_deals
      where contact_email is not null and lower(btrim(contact_email)) = any(${normalized}::text[])
    `;
    return new Set(rows.map((r) => asStr(r.email)).filter(Boolean));
  }

  async isPhoneHashSuppressed(phoneHash: string): Promise<boolean> {
    return isGloballySuppressedPhoneHash(this.sql, phoneHash);
  }

  async listHumans(
    filter?: { city?: string; role?: HumanRole; stopped?: boolean } & PaginationFilter,
  ): Promise<HumanPartner[]> {
    const { limit, offset } = normalizePagination(filter);
    const stoppedParam = filter?.stopped === undefined ? null : filter.stopped;
    const rows = await this.sql`
      select * from marketing.humans
      where (${filter?.city ?? null}::text is null or city = ${filter?.city ?? null})
        and (${filter?.role ?? null}::text is null or role = ${filter?.role ?? null})
        and (${stoppedParam}::boolean is null or stopped = ${stoppedParam})
      order by created_at desc
      limit ${limit} offset ${offset}
    `;
    return allRows(rows).map((r) => this.mapHuman(r));
  }

  runContactStop<T>(run: (db?: SQL) => Promise<T>): Promise<T> {
    return this.sql.begin(run);
  }

  async markHumanStopped(id: string, reason: string, db?: SQL): ReturnType<MarketingStore["markHumanStopped"]> {
    if (!db) return this.sql.begin(tx => this.markHumanStopped(id, reason, tx));
    const now = new Date(this.clock.now());
    const row = firstRow(await db`update marketing.humans set
      stopped = true, stop_reason = ${reason}, stopped_at = coalesce(stopped_at, ${now}), updated_at = ${now}
      where id = ${id} returning *`);
    if (!row) throw new Error(`Human not found: ${id}`);
    const human = this.mapHuman(row);
    const platformHash = asOptStr(row.platform_phone_hash);
    const keys = new Set([human.handleOrEmailHmac, asOptStr(row.phone_hash), platformHash]);
    for (const contactHash of keys) {
      if (contactHash) await this.recordContactSuppression({ contactHash, reason, sourceChannel: human.channel }, db);
    }
    return { human, platformPhoneHash: platformHash };
  }

  async markHumanBanned(id: string, reason: string): Promise<HumanPartner> {
    const now = new Date(this.clock.now());
    const rows = await this.sql`
      update marketing.humans set
        banned = true,
        ban_reason = ${reason},
        stopped = true,
        stop_reason = ${reason},
        stopped_at = coalesce(stopped_at, ${now}),
        updated_at = ${now}
      where id = ${id}
      returning *
    `;
    const r = firstRow(rows);
    if (!r) throw new Error(`Human not found: ${id}`);
    return this.mapHuman(r);
  }

  async recordHumanAge(id: string, age: number): Promise<HumanPartnerRecord> {
    const validAge = validPersistableAge(age);
    const now = new Date(this.clock.now());
    // Atomic youngest-reading-wins update.
    const rows = await this.sql`
      update marketing.humans set
        age_years = case
          when age_years is null then ${validAge}::smallint
          when ${validAge}::smallint is null then age_years
          else least(age_years, ${validAge}::smallint)
        end,
        age_verified = coalesce(
          case
            when age_years is null then ${validAge}::smallint
            when ${validAge}::smallint is null then age_years
            else least(age_years, ${validAge}::smallint)
          end between 18 and 120,
          false
        ),
        updated_at = ${now}
      where id = ${id}
      returning *
    `;
    const r = firstRow(rows);
    if (!r) throw new Error(`Human not found: ${id}`);
    return this.mapHuman(r);
  }

  async markHumanW9Verified(
    id: string,
    verified: boolean,
    verifiedAt?: string | null,
  ): Promise<HumanPartnerRecord> {
    const now = new Date(this.clock.now());
    const at = verified ? (verifiedAt ? new Date(verifiedAt) : now) : null;
    const rows = await this.sql`
      update marketing.humans set
        w9_verified = ${Boolean(verified)},
        w9_verified_at = ${at},
        updated_at = ${now}
      where id = ${id}
      returning *
    `;
    const r = firstRow(rows);
    if (!r) throw new Error(`Human not found: ${id}`);
    return this.mapHuman(r);
  }

  async isHumanW9Verified(id: string): Promise<boolean> {
    const rows = await this.sql`select w9_verified from marketing.humans where id = ${id}`;
    return asBool(firstRow(rows)?.w9_verified);
  }

  async createTask(input: CreateTaskInput): Promise<MarketingTask> {
    const campaign = await this.getCampaign(input.campaignId);
    if (!campaign) throw new Error(`Campaign not found: ${input.campaignId}`);
    const payoutRail: PayoutRail = input.payoutRail ?? (input.tier >= 3 ? "fiat_stripe" : "none");
    const status: TaskStatus = input.status ?? "drafted";

    if (payoutRail === "slop_cash") {
      if (!isOssDevBounty(input.taskKind === "oss_dev_bounty")) {
        throw new PolicyViolationError(
          "SLOP_CASH_OSS_ONLY",
          "inv_slop_cash_disabled",
          "slop_cash payout rail is restricted strictly to oss_dev_bounty tasks.",
        );
      }
      if (!campaign.slopCashEnabled || !input.slopCashEnvEnabled) {
        throw new PolicyViolationError(
          "SLOP_CASH_DISABLED",
          "inv_slop_cash_disabled",
          "Cannot create slop_cash task while slop.cash is disabled.",
        );
      }
    }

    const requiresAdultWorker = input.tier === 4 && HIRED_OR_LATER_STATUSES.has(status);
    const persistTask = async (tx: SQL) => {
      const human = input.assigneeHumanId ? await this.getHuman(input.assigneeHumanId, tx) : null;
      const effectiveAge = minAgeReading(
        human?.lowestAge,
        validPersistableAge(input.assigneeAgeYears),
      );
      if (requiresAdultWorker) {
        if (!isAdultReading(effectiveAge) || await this.hasMinorWorkerDecision(tx, human)) {
          throw new PolicyViolationError(
            "UNDERAGE_OR_UNKNOWN_WORKER",
            "inv_adult_only_paid",
            "Tier 4 task requires a verified 18+ adult before hiring.",
          );
        }
      }
      if (status === "paid") {
        throw new PolicyViolationError(
          "DIRECT_PAID_FORBIDDEN",
          "inv_proof_required_before_payout",
          "Tasks cannot be created directly in paid state; use evaluateProof and markTaskPaid.",
        );
      }

      const now = new Date(this.clock.now());
      const id = input.id ?? this.idGen();
      const dbStatus = status === "pending_settlement" ? "payout_queued" : status;
      const metaJson = status === "pending_settlement" ? JSON.stringify({ logicalStatus: "pending_settlement" }) : "{}";
      const rows = await tx`
        insert into marketing.tasks (
          id, campaign_id, human_id, tier, task_kind, app_id, city, desire_lane, title, brief_text,
          vendor_channel, worker_age_years, amount_cents, qr_batch_code, short_url,
          payout_rail, proof_verified, status, metadata, created_at, updated_at
        ) values (
          ${id}, ${input.campaignId}, ${input.assigneeHumanId ?? null}, ${input.tier},
          ${input.taskKind}, ${campaign.appId}, ${input.city ?? campaign.city},
          ${input.desireLane ?? campaign.desireLane ?? null},
          ${input.title}, ${input.briefText}, ${input.vendorChannel},
          ${effectiveAge}, ${input.amountCents ?? 0}, ${input.qrBatchCode ?? null},
          ${input.dubShortUrl ?? null}, ${payoutRail}, false,
          ${dbStatus}, ${metaJson}::jsonb, ${now}, ${now}
        ) returning *
      `;
      return this.mapTask(firstRow(rows)!);
    };
    return requiresAdultWorker ? this.sql.begin(persistTask) : persistTask(this.sql);
  }

  async getTask(id: string): Promise<MarketingTask | null> {
    const rows = await this.sql`select * from marketing.tasks where id = ${id}`;
    const r = firstRow(rows);
    return r ? this.mapTask(r) : null;
  }

  async listTasks(
    filter?: {
      campaignId?: string;
      status?: TaskStatus;
      taskKind?: TaskKind;
      city?: string;
    } & PaginationFilter,
  ): Promise<MarketingTask[]> {
    const { limit, offset } = normalizePagination(filter);
    const rows = await this.sql`
      select * from marketing.tasks
      where (${filter?.campaignId ?? null}::text is null or campaign_id = ${filter?.campaignId ?? null})
        and (${filter?.status ?? null}::text is null or status = ${filter?.status ?? null})
        and (${filter?.taskKind ?? null}::text is null or task_kind = ${filter?.taskKind ?? null})
        and (${filter?.city ?? null}::text is null or city = ${filter?.city ?? null})
      order by created_at desc
      limit ${limit} offset ${offset}
    `;
    return allRows(rows).map((r) => this.mapTask(r));
  }

  async updateTask(id: string, patch: UpdateTaskInput): Promise<MarketingTask> {
    return this.sql.begin(async (tx) => {
      const tr = firstRow(await tx`select * from marketing.tasks where id = ${id} for update`);
      if (!tr) throw new Error(`Task not found: ${id}`);
      const existing = this.mapTask(tr);
      if ((patch.status !== undefined || patch.assigneeHumanId !== undefined || patch.assigneeAgeYears !== undefined ||
          patch.amountCents !== undefined || patch.payoutRail !== undefined || patch.proofVerified !== undefined ||
          patch.paidAt !== undefined) && await this.findFiatPayout(tx, id)) {
        throw new PolicyViolationError("FIAT_PAYOUT_EXISTS", "inv_proof_required_before_payout", "Payout terms are fixed.");
      }
      if (patch.status === "paid") {
        throw new PolicyViolationError(
          "DIRECT_PAID_FORBIDDEN",
          "inv_proof_required_before_payout",
          "Use markTaskPaid to transition a task to paid.",
        );
      }

      const nextRail = patch.payoutRail ?? existing.payoutRail;
      if (nextRail === "slop_cash") {
        if (!isOssDevBounty(existing.taskKind === "oss_dev_bounty")) {
          throw new PolicyViolationError(
            "SLOP_CASH_OSS_ONLY",
            "inv_slop_cash_disabled",
            "slop_cash payout rail is restricted strictly to oss_dev_bounty tasks.",
          );
        }
        const cr = firstRow(
          await tx`select slop_cash_enabled from marketing.campaigns where id = ${existing.campaignId}`,
        );
        if (!cr || !asBool(cr.slop_cash_enabled) || !patch.slopCashEnvEnabled) {
          throw new PolicyViolationError(
            "SLOP_CASH_DISABLED",
            "inv_slop_cash_disabled",
            "Cannot set slop_cash payout rail while slop.cash is disabled.",
          );
        }
      }

      const humanId =
        patch.assigneeHumanId !== undefined ? patch.assigneeHumanId : existing.assigneeHumanId;
      const human = humanId ? await this.getHuman(humanId, tx) : null;
      const nextAge = minAgeReading(
        existing.assigneeAgeYears,
        human?.lowestAge,
        patch.assigneeAgeYears !== undefined ? validPersistableAge(patch.assigneeAgeYears) : null,
      );
      const nextStatus = patch.status ?? existing.status;
      if (existing.tier === 4 && HIRED_OR_LATER_STATUSES.has(nextStatus)) {
        if (!isAdultReading(nextAge) || await this.hasMinorWorkerDecision(tx, human)) {
          throw new PolicyViolationError(
            "UNDERAGE_OR_UNKNOWN_WORKER",
            "inv_adult_only_paid",
            "Cannot hire or advance Tier 4 task without verified adult age (18..120).",
          );
        }
      }

      const now = new Date(this.clock.now());
      const dbStatus = nextStatus === "pending_settlement" ? "payout_queued" : nextStatus;
      const rows = await tx`
        update marketing.tasks set
          title = ${patch.title ?? existing.title},
          brief_text = ${patch.briefText ?? existing.briefText},
          human_id = ${humanId},
          worker_age_years = ${nextAge},
          amount_cents = ${patch.amountCents ?? existing.amountCents},
          qr_batch_code = ${patch.qrBatchCode !== undefined ? patch.qrBatchCode : existing.qrBatchCode},
          short_url = ${patch.dubShortUrl !== undefined ? patch.dubShortUrl : existing.dubShortUrl},
          payout_rail = ${nextRail},
          proof_verified = ${patch.proofVerified ?? existing.proofVerified},
          status = ${dbStatus},
          metadata = case
            when ${nextStatus === "pending_settlement"} then coalesce(metadata, '{}'::jsonb) || '{"logicalStatus":"pending_settlement"}'::jsonb
            else coalesce(metadata, '{}'::jsonb) - 'logicalStatus'
          end,
          paid_at = ${patch.paidAt !== undefined ? (patch.paidAt ? new Date(patch.paidAt) : null) : (existing.paidAt ? new Date(existing.paidAt) : null)},
          updated_at = ${now}
        where id = ${id}
        returning *
      `;
      return this.mapTask(firstRow(rows)!);
    });
  }

  private async authorizeSpendInTx(
    tx: SQL,
    input: AuthorizeSpendInput,
  ): Promise<AuthorizeSpendResult> {
    // Lock campaign row FIRST to prevent idempotency/cap races (C-01 / C-02 / H-03).
    const cr = firstRow(
      await tx`select * from marketing.campaigns where id = ${input.campaignId} for update`,
    );
    if (!cr) throw new Error(`Campaign not found: ${input.campaignId}`);
    const existingFiatPayout = input.taskId ? await this.findFiatPayout(tx, input.taskId) : undefined;
    if (
      input.idempotencyKey.startsWith(FIAT_CORRELATION_PREFIX) ||
      (existingFiatPayout && !(input.entryType === "refund" && existingFiatPayout.state === "settled"))
    ) {
      throw new PolicyViolationError("FIAT_PAYOUT_EXISTS", "inv_budget_never_exceeded", "Use the fiat payout settlement path.");
    }
    if (input.taskId) {
      const task = firstRow(await tx`select campaign_id from marketing.tasks where id = ${input.taskId}`);
      if (task && task.campaign_id !== input.campaignId) {
        throw new PolicyViolationError("TASK_CAMPAIGN_MISMATCH", "inv_budget_never_exceeded", "Task belongs to another campaign.");
      }
    }

    const existingEntry = firstRow(
      await tx`select * from marketing.budget_ledger where idempotency_key = ${input.idempotencyKey}`,
    );
    if (existingEntry) {
      const mapped = this.mapBudgetEntry(existingEntry);
      if (
        mapped.campaignId !== input.campaignId ||
        (mapped.taskId ?? null) !== (input.taskId ?? null) ||
        mapped.amountCents !== input.amountCents ||
        mapped.entryType !== input.entryType
      ) {
        throw new PolicyViolationError(
          "IDEMPOTENCY_KEY_CONFLICT",
          "inv_budget_never_exceeded",
          `Idempotency key '${input.idempotencyKey}' already used for a different spend payload.`,
        );
      }
      const daily = await this.dailySpentForCampaign(tx, input.campaignId, toJsonObj(cr.metadata));
      return {
        entry: mapped,
        campaign: this.mapCampaign(cr, daily),
        replayed: true,
      };
    }
    if (existingFiatPayout) {
      const refunded = firstRow(await tx`
        select coalesce(sum(amount_cents), 0)::int as cents from marketing.budget_ledger
        where task_id = ${input.taskId ?? null} and entry_type = 'refund'
      `);
      if (asNum(refunded?.cents) + input.amountCents > asNum(existingFiatPayout.amount_cents)) {
        throw new PolicyViolationError("REFUND_EXCEEDS_PAYOUT", "inv_budget_never_exceeded", "Refund exceeds the settled fiat payout.");
      }
    }

    const daily = await this.dailySpentForCampaign(tx, input.campaignId, toJsonObj(cr.metadata));
    const campaign = this.mapCampaign(cr, daily);

    const useSlopCash = Boolean(input.useSlopCash || input.adapterId === "slop_cash");
    let taskKind = input.taskKind;
    if (!taskKind && input.taskId) {
      const tr = firstRow(await tx`select task_kind from marketing.tasks where id = ${input.taskId}`);
      if (tr) taskKind = asStr(tr.task_kind) as TaskKind;
    }
    const fromReserve = input.entryType === "commit" && Boolean(input.fromReserve);
    const changesExistingSpend = input.entryType === "release" || input.entryType === "refund";
    const held = fromReserve || changesExistingSpend ? await this.fiatHeldForCampaign(tx, input.campaignId) : 0;
    if ((fromReserve || (input.entryType === "release" && held > 0)) && campaign.reservedCents - held < input.amountCents) {
      throw new PolicyViolationError("INSUFFICIENT_RESERVE", "inv_budget_never_exceeded", "Insufficient unallocated reserve.");
    }
    if (input.entryType === "refund" && held > 0 && campaign.spentCents < input.amountCents) {
      throw new PolicyViolationError("INSUFFICIENT_SETTLED_SPEND", "inv_budget_never_exceeded", "Refund requires settled spend.");
    }

    if (input.entryType === "reserve" || input.entryType === "commit") {
      assertSpendAuth({
        campaign: {
          ...campaign,
          billingArmed: campaign.billingArmed || Boolean(input.allowUnarmedMockTwin),
          dailySpentCents: fromReserve ? Math.max(daily, held + input.amountCents) : daily,
        },
        tier: input.tier,
        amountCents: input.amountCents,
        useSlopCash,
        slopCashEnvEnabled: Boolean(input.slopCashEnvEnabled),
        taskKind,
        fromReserve,
      });
    } else if (!Number.isSafeInteger(input.amountCents) || input.amountCents <= 0) {
      throw new PolicyViolationError(
        "INVALID_AMOUNT",
        "inv_budget_never_exceeded",
        "Budget ledger entries require a positive integer amountCents.",
      );
    }
    if (input.adjustsEntryId !== undefined) {
      const sourceType = input.entryType === "release" ? "reserve" : "commit";
      const source = changesExistingSpend && /^[1-9]\d{0,17}$/.test(input.adjustsEntryId) && firstRow(await tx`
        select source.amount_cents, coalesce((
          select sum(amount_cents) from marketing.budget_ledger where adjusts_entry_id = source.id
        ), 0)::int as adjusted_cents
        from marketing.budget_ledger source
        where source.id = ${input.adjustsEntryId}::bigint and source.campaign_id = ${input.campaignId}
          and source.task_id is not distinct from ${input.taskId ?? null}::text
          and source.entry_type = ${sourceType} and not source.from_reserve
          and not exists (
            select 1 from marketing.budget_ledger prior
            where prior.campaign_id = source.campaign_id and prior.id > source.id
              and prior.adjusts_entry_id is null
              and (
                (source.entry_type = 'reserve' and (prior.entry_type = 'release'
                  or (prior.entry_type = 'commit' and prior.from_reserve)))
                or (source.entry_type = 'commit' and prior.entry_type = 'refund')
              )
          )
      `);
      const available = input.entryType === "release" ? campaign.reservedCents - held : campaign.spentCents;
      if (!source || available < input.amountCents || asNum(source.amount_cents) - asNum(source.adjusted_cents) < input.amountCents) {
        throw new PolicyViolationError("INVALID_BUDGET_ADJUSTMENT", "inv_budget_never_exceeded", "Adjustment needs a matching funded ledger entry.");
      }
    }

    let nextReserved = campaign.reservedCents;
    let nextSpent = campaign.spentCents;
    if (input.entryType === "reserve") {
      nextReserved += input.amountCents;
    } else if (input.entryType === "commit") {
      if (fromReserve) nextReserved -= input.amountCents;
      nextSpent += input.amountCents;
    } else if (input.entryType === "release") {
      nextReserved = Math.max(held, nextReserved - input.amountCents);
    } else if (input.entryType === "refund") {
      nextSpent = Math.max(0, nextSpent - input.amountCents);
    }

    const now = new Date(this.clock.now());
    const insertedRows = await tx`
      insert into marketing.budget_ledger (
        campaign_id, task_id, adapter_id, tier, amount_cents, entry_type,
        from_reserve, payout_rail, idempotency_key, external_ref, adjusts_entry_id, created_at
      ) values (
        ${input.campaignId}, ${input.taskId ?? null}, ${input.adapterId}, ${input.tier},
        ${input.amountCents}, ${input.entryType}, ${fromReserve},
        ${useSlopCash ? "slop_cash" : input.tier >= 3 ? "fiat_stripe" : "none"},
        ${input.idempotencyKey}, ${input.externalRef ?? null}, ${input.adjustsEntryId ?? null}::bigint, ${now}
      )
      on conflict (idempotency_key) do nothing
      returning *
    `;
    const inserted = firstRow(insertedRows);
    if (!inserted) {
      const replayEntry = firstRow(
        await tx`select * from marketing.budget_ledger where idempotency_key = ${input.idempotencyKey}`,
      )!;
      return {
        entry: this.mapBudgetEntry(replayEntry),
        campaign,
        replayed: true,
      };
    }

    const updatedDaily = await this.dailySpentForCampaign(tx, input.campaignId, toJsonObj(cr.metadata));
    const updatedCampaignRows = await tx`
      update marketing.campaigns set
        reserved_cents = ${nextReserved},
        spent_cents = ${nextSpent},
        daily_spent_cents = ${updatedDaily},
        updated_at = ${now}
      where id = ${input.campaignId}
      returning *
    `;
    return {
      entry: this.mapBudgetEntry(inserted),
      campaign: this.mapCampaign(firstRow(updatedCampaignRows)!, updatedDaily),
      replayed: false,
    };
  }

  async markTaskPaid(
    taskId: string,
    opts: MarkTaskPaidOptions,
  ): Promise<{ task: MarketingTask; entry: BudgetEntry; campaign: Campaign }> {
    return this.sql.begin(async (tx) => {
      // C-01: Single atomic transaction with deterministic lock order (campaign -> task).
      const lookupRow = firstRow(
        await tx`select campaign_id from marketing.tasks where id = ${taskId}`,
      );
      if (!lookupRow) throw new Error(`Task not found: ${taskId}`);
      const campaignId = asStr(lookupRow.campaign_id);

      await tx`select id from marketing.campaigns where id = ${campaignId} for update`;
      const tr = firstRow(await tx`select * from marketing.tasks where id = ${taskId} for update`);
      if (!tr) throw new Error(`Task not found: ${taskId}`);
      const task = this.mapTask(tr);
      if (await this.findFiatPayout(tx, taskId)) {
        throw new PolicyViolationError("FIAT_PAYOUT_EXISTS", "inv_proof_required_before_payout", "Use the fiat payout settlement path.");
      }

      if (task.status === "paid") {
        throw new PolicyViolationError(
          "TASK_ALREADY_PAID",
          "inv_budget_never_exceeded",
          `Task ${task.id} is already paid.`,
        );
      }
      if (task.status === "cancelled") {
        throw new PolicyViolationError(
          "TASK_CANCELLED",
          "inv_budget_never_exceeded",
          `Task ${task.id} is cancelled and cannot be paid.`,
        );
      }

      const human = task.assigneeHumanId ? await this.getHuman(task.assigneeHumanId, tx) : null;
      if (task.tier === 4) assertNoMinorWorkerDecision(await this.hasMinorWorkerDecision(tx, human));

      // H-01: Prioritize verified proofs deterministically over same-timestamp or later rejected/pending rows.
      const proofRow = firstRow(await tx`
        select * from marketing.proofs
        where task_id = ${taskId}
        order by (verifier_verdict = 'verified') desc, verified_at desc nulls last, created_at desc, id desc
        limit 1
      `);
      const bestProof = proofRow ? this.mapProof(proofRow) : null;
      assertProofAndAdultForPayoutPolicy(task, bestProof, human);
      if (opts.annualW9Recheck && task.assigneeHumanId) {
        await this.assertAnnualW9CapInTx(tx, task, opts.annualW9Recheck.hasW9);
      }

      const { entry, campaign } = await this.authorizeSpendInTx(tx, {
        campaignId: task.campaignId,
        taskId: task.id,
        adapterId: opts.adapterId,
        tier: task.tier,
        amountCents: task.amountCents,
        entryType: "commit",
        idempotencyKey: opts.idempotencyKey,
        externalRef: opts.externalRef ?? null,
        useSlopCash: task.payoutRail === "slop_cash",
        slopCashEnvEnabled: Boolean(opts.slopCashEnvEnabled),
        taskKind: task.taskKind,
        fromReserve: opts.fromReserve,
      });

      const now = new Date(this.clock.now());
      const resolvedPaidAge = minAgeReading(task.assigneeAgeYears, human?.lowestAge);
      const paidTaskRows = await tx`
        update marketing.tasks set
          status = 'paid',
          worker_age_years = coalesce(worker_age_years, ${resolvedPaidAge}),
          paid_at = ${now},
          updated_at = ${now}
        where id = ${taskId}
        returning *
      `;
      return { task: this.mapTask(firstRow(paidTaskRows)!), entry, campaign };
    });
  }

  private async assertAnnualW9CapInTx(tx: SQL, task: MarketingTask, hasW9: boolean): Promise<void> {
    const workerId = task.assigneeHumanId;
    if (!workerId) return;
    const workerRow = firstRow(await tx`select w9_verified from marketing.humans where id = ${workerId} for update`);
    if (hasW9 || asBool(workerRow?.w9_verified)) return;
    const nowYear = new Date(this.clock.now()).getUTCFullYear();
    const yearStart = new Date(Date.UTC(nowYear, 0, 1));
    const nextYearStart = new Date(Date.UTC(nowYear + 1, 0, 1));
    const annualRow = firstRow(await tx`
      select
        (
          coalesce((
            select sum(amount_cents)::bigint from marketing.tasks
            where human_id = ${workerId}
              and status = 'paid'
              and paid_at >= ${yearStart}
              and paid_at < ${nextYearStart}
          ), 0) +
          coalesce((
            select sum(amount_cents)::bigint from marketing.antifraud_claims
            where worker_id = ${workerId}
              and status = 'approved'
              and task_id is null
              and created_at >= ${yearStart}
              and created_at < ${nextYearStart}
          ), 0)
        )::int as paid_total,
        coalesce((
          select sum(amount_cents)::bigint from marketing.antifraud_claims
          where worker_id = ${workerId}
            and status = 'approved'
            and created_at >= ${yearStart}
            and created_at < ${nextYearStart}
        ), 0)::int as claims_total
    `);
    const annual = Math.max(asNum(annualRow?.paid_total), asNum(annualRow?.claims_total));
    if (annual + task.amountCents > w9AnnualThresholdCents) {
      throw new PolicyViolationError(
        "W9_REQUIRED",
        "inv_antifraud_caps_respected",
        `Worker ${workerId} annual paid ${annual}c plus ${task.amountCents}c exceeds the W-9 threshold ${w9AnnualThresholdCents}c without a verified W-9.`,
      );
    }
  }

  private async findFiatPayout(tx: SQL, taskIdOrCorrelation: string): Promise<Row | undefined> {
    const ref = taskIdOrCorrelation.trim();
    return firstRow(
      await tx`select * from marketing.fiat_payouts where task_id = ${ref} or correlation = ${ref}`,
    );
  }

  private decodeFiatPayout(row: Row): FiatPayoutClaim {
    const { rail, realm, currency } = row;
    if ((rail !== "fiat_stripe" && rail !== "fiat_tremendous") || (realm !== "sandbox" && realm !== "live") || currency !== "usd") {
      throw new Error("Invalid stored fiat payout terms.");
    }
    return {
      taskId: asStr(row.task_id), proofId: asStr(row.proof_id), workerId: asStr(row.worker_id),
      version: asStr(row.binding_version), rail, realm, providerAccount: asStr(row.provider_account),
      fundingRef: asStr(row.funding_ref), destinationRef: asStr(row.destination_ref),
      amountCents: asNum(row.amount_cents), correlation: asStr(row.correlation), currency,
    };
  }

  private async fiatPayoutState(tx: SQL, task: MarketingTask, campaign: Row, payout: Row): Promise<FiatPayoutState> {
    if (payout.state === "in_doubt") return { kind: "pending", task };
    if (payout.state !== "settled") return { kind: "blocked", reason: "FIAT_PAYOUT_NO_EFFECT" };
    const entry = firstRow(await tx`
      select * from marketing.budget_ledger
      where idempotency_key = ${asStr(payout.correlation)} and task_id = ${task.id} and entry_type = 'commit'
    `);
    if (!entry) throw new Error("Settled fiat payout is missing its ledger entry.");
    const daily = await this.dailySpentForCampaign(tx, task.campaignId, toJsonObj(campaign.metadata));
    return { kind: "paid", task, entry: this.mapBudgetEntry(entry), campaign: this.mapCampaign(campaign, daily) };
  }

  private async lockFiatTask(tx: SQL, taskId: string): Promise<{ task: MarketingTask; campaign: Row }> {
    const lookup = firstRow(await tx`select campaign_id from marketing.tasks where id = ${taskId}`);
    if (!lookup) throw new Error("Fiat payout task not found.");
    const campaign = firstRow(await tx`
      select * from marketing.campaigns where id = ${asStr(lookup.campaign_id)} for update
    `);
    const row = firstRow(await tx`select * from marketing.tasks where id = ${taskId} for update`);
    if (!campaign || !row) throw new Error("Fiat payout task or campaign not found.");
    return { task: this.mapTask(row), campaign };
  }

  async claimFiatPayout({ taskId, proofId }: { taskId: string; proofId: string }): Promise<FiatPayoutAdmission> {
    return this.sql.begin(async (tx) => {
      const { task, campaign: campaignRow } = await this.lockFiatTask(tx, taskId);
      const previous = await this.findFiatPayout(tx, task.id);
      if (previous) return this.fiatPayoutState(tx, task, campaignRow, previous);
      if (task.status !== "proof_verified") return { kind: "blocked", reason: "FIAT_PAYOUT_TASK_NOT_READY" };
      if (task.tier < 3) return { kind: "blocked", reason: "FIAT_PAYOUT_TIER_UNSUPPORTED" };
      const rail = task.payoutRail;
      if (rail !== "fiat_stripe" && rail !== "fiat_tremendous") {
        return { kind: "blocked", reason: "FIAT_PAYOUT_RAIL_UNSUPPORTED" };
      }
      const workerId = task.assigneeHumanId;
      const workerRow = workerId && firstRow(await tx`select * from marketing.humans where id = ${workerId} for update`);
      if (!workerRow || !workerId || !asBool(workerRow.contract_signed) || !workerRow.contract_signed_at) {
        return { kind: "blocked", reason: "FIAT_PAYOUT_WORKER_UNVERIFIED" };
      }
      const human = this.mapHuman(workerRow);
      if (!asBool(workerRow.age_verified) || !isAdultReading(human.lowestAge) || human.banned ||
          await this.hasMinorWorkerDecision(tx, human)) {
        return { kind: "blocked", reason: "FIAT_PAYOUT_WORKER_UNVERIFIED" };
      }
      const proofRow = firstRow(await tx`
        select * from marketing.proofs where id = ${proofId} and task_id = ${taskId} and human_id = ${workerId} for update
      `);
      const proof = proofRow ? this.mapProof(proofRow) : null;
      if (!proof?.evidenceUrl || proof.verdict !== "verified" ||
          (task.taskKind === "creator_video" && (proof.proofKind !== "creator_video" || !proof.likenessReleaseOk))) {
        return { kind: "blocked", reason: "FIAT_PAYOUT_PROOF_UNVERIFIED" };
      }
      assertProofAndAdultForPayoutPolicy(task, proof, human);
      const destination = this.verifiedFiatDestinations?.({ workerId, rail });
      if (!destination || destination.workerId !== workerId || destination.rail !== rail ||
          !destination.version.trim() || !destination.providerAccount.trim() ||
          !destination.fundingRef.trim() || !destination.destinationRef.trim()) {
        return { kind: "blocked", reason: "FIAT_PAYOUT_DESTINATION_UNVERIFIED" };
      }
      const historical = firstRow(await tx`
        select 1 as found from marketing.budget_ledger where task_id = ${task.id} and entry_type = 'commit' limit 1
      `);
      if (historical) return { kind: "blocked", reason: "FIAT_PAYOUT_LEGACY_RECONCILIATION_REQUIRED" };
      const daily = await this.dailySpentForCampaign(tx, task.campaignId, toJsonObj(campaignRow.metadata));
      const campaign = this.mapCampaign(campaignRow, daily);
      if (campaign.status !== "active") return { kind: "blocked", reason: "FIAT_PAYOUT_CAMPAIGN_INACTIVE" };
      assertSpendAuth({
        campaign, tier: task.tier, amountCents: task.amountCents, taskKind: task.taskKind,
        useSlopCash: false, slopCashEnvEnabled: false,
      });
      const now = new Date(this.clock.now());
      const nowYear = now.getUTCFullYear();
      const yearStart = new Date(Date.UTC(nowYear, 0, 1));
      const nextYearStart = new Date(Date.UTC(nowYear + 1, 0, 1));
      const annualRow = firstRow(await tx`
        select
          coalesce((
            select sum(amount_cents) from marketing.tasks
            where human_id = ${workerId}
              and status = 'paid'
              and paid_at >= ${yearStart}
              and paid_at < ${nextYearStart}
          ), 0)::int as annual_paid_cents,
          coalesce((
            select sum(amount_cents) from marketing.fiat_payouts
            where worker_id = ${workerId}
              and state = 'in_doubt'
          ), 0)::int as pending_held_cents
      `);
      const annualCommitted = asNum(annualRow?.annual_paid_cents);
      const pendingHeld = asNum(annualRow?.pending_held_cents);
      const w9Verified = asBool(workerRow.w9_verified);
      if (!w9Verified && annualCommitted + pendingHeld + task.amountCents > w9AnnualThresholdCents) {
        return { kind: "blocked", reason: "FIAT_PAYOUT_W9_REQUIRED" };
      }
      const claim: FiatPayoutClaim = {
        ...destination, taskId, proofId, amountCents: task.amountCents, currency: "usd",
        correlation: `${FIAT_CORRELATION_PREFIX}${this.idGen()}`,
      };
      await tx`
        insert into marketing.fiat_payouts (
          task_id, proof_id, worker_id, binding_version, rail, realm, provider_account,
          funding_ref, destination_ref, amount_cents, currency, correlation, state, claimed_at
        ) values (
          ${taskId}, ${proofId}, ${workerId}, ${claim.version}, ${rail}, ${claim.realm}, ${claim.providerAccount},
          ${claim.fundingRef}, ${claim.destinationRef}, ${claim.amountCents}, ${claim.currency}, ${claim.correlation}, 'in_doubt', ${now}
        )
      `;
      await tx`update marketing.tasks set status = 'payout_queued', updated_at = ${now} where id = ${taskId}`;
      await tx`
        update marketing.campaigns set reserved_cents = reserved_cents + ${claim.amountCents},
          daily_spent_cents = ${daily + claim.amountCents}, updated_at = ${now} where id = ${campaign.id}
      `;
      return { kind: "dispatch", claim };
    });
  }

  async readPendingFiatPayout(taskId: string): Promise<FiatPayoutClaim | null> {
    const row = await this.findFiatPayout(this.sql, taskId);
    return row?.state === "in_doubt" ? this.decodeFiatPayout(row) : null;
  }

  async finishFiatPayout(claim: FiatPayoutClaim, outcome: FiatPayoutOutcome): Promise<FiatPayoutState> {
    return this.sql.begin(async (tx) => {
      const { task, campaign: campaignRow } = await this.lockFiatTask(tx, claim.taskId);
      const stored = await this.findFiatPayout(tx, task.id);
      if (!stored || !sameFiatPayoutClaim(claim, this.decodeFiatPayout(stored))) {
        return { kind: "blocked", reason: "FIAT_PAYOUT_CLAIM_MISMATCH" };
      }
      if (stored.state !== "in_doubt") return this.fiatPayoutState(tx, task, campaignRow, stored);
      if (outcome.kind === "unknown" || !sameFiatPayoutClaim(claim, outcome.claim)) {
        return { kind: "pending", task };
      }
      const externalRef = outcome.externalRef.trim();
      if (!externalRef) return { kind: "pending", task };
      const paid = outcome.kind === "settled";
      const now = new Date(this.clock.now());
      const updatedPayout = firstRow(await tx`
        update marketing.fiat_payouts set state = ${outcome.kind}, terminal_ref = ${externalRef}, resolved_at = ${now}
        where task_id = ${task.id} returning *
      `)!;
      if (paid) {
        await tx`
          insert into marketing.budget_ledger (
            campaign_id, task_id, human_id, adapter_id, tier, amount_cents, entry_type,
            payout_rail, idempotency_key, external_ref, created_at
          ) values (
            ${task.campaignId}, ${task.id}, ${claim.workerId}, 'payouts', ${task.tier}, ${claim.amountCents}, 'commit',
            ${claim.rail}, ${claim.correlation}, ${externalRef}, ${now}
          )
        `;
      }
      const currentProof = paid ? undefined : firstRow(await tx`
        select 1 as verified from marketing.proofs
        where task_id = ${task.id} and human_id = ${claim.workerId} and verifier_verdict = 'verified' limit 1
      `);
      const updatedTask = firstRow(await tx`
        update marketing.tasks set status = ${paid ? "paid" : currentProof ? "proof_verified" : "disputed"},
          proof_verified = ${paid || Boolean(currentProof)},
          paid_at = ${paid ? now : null}, updated_at = ${now} where id = ${task.id} returning *
      `)!;
      const daily = await this.dailySpentForCampaign(tx, task.campaignId, toJsonObj(campaignRow.metadata));
      const updatedCampaign = firstRow(await tx`
        update marketing.campaigns set reserved_cents = reserved_cents - ${claim.amountCents},
          spent_cents = spent_cents + ${paid ? claim.amountCents : 0},
          daily_spent_cents = ${daily}, updated_at = ${now}
        where id = ${task.campaignId} returning *
      `)!;
      return this.fiatPayoutState(tx, this.mapTask(updatedTask), updatedCampaign, updatedPayout);
    });
  }

  async createProof(input: CreateProofInput): Promise<ProofSubmission> {
    return this.sql.begin(async (tx) => {
      const tr = firstRow(
        await tx`select * from marketing.tasks where id = ${input.taskId} for update`,
      );
      if (!tr) throw new Error(`Task not found: ${input.taskId}`);
      const task = this.mapTask(tr);
      const id = input.id ?? this.idGen();
      const now = new Date(this.clock.now());
      const hashes = JSON.stringify(input.checkinMediaHashes ?? []);
      const rows = await tx`
        insert into marketing.proofs (
          id, task_id, human_id, proof_kind, evidence_url, checkin_media_hashes,
          geo_time_valid, qr_scans_count, verified_signups_count, ftc_disclosed,
          likeness_releases_count, featured_interviewees_count, likeness_release_ok,
          verifier_verdict, verifier_notes, created_at
        ) values (
          ${id}, ${input.taskId}, ${task.assigneeHumanId}, ${input.proofKind},
          ${input.evidenceUrl ?? null}, ${hashes}::text::jsonb,
          ${input.geoTimeValid ?? false}, ${input.qrScansCount ?? 0},
          ${input.verifiedSignupsCount ?? 0}, ${input.ftcDisclosed ?? false},
          ${input.likenessReleaseOk ? 1 : 0}, ${input.proofKind === "creator_video" ? 1 : 0},
          ${input.likenessReleaseOk ?? false}, 'pending', ${input.verifierNotes ?? null}, ${now}
        ) returning *
      `;
      const canMarkSubmitted =
        task.status !== "paid" &&
        task.status !== "cancelled" &&
        task.status !== "proof_verified" &&
        task.status !== "payout_queued" &&
        (task.tier < 4 || isAdultReading(task.assigneeAgeYears));
      if (canMarkSubmitted) {
        await tx`
          update marketing.tasks set status = 'proof_submitted', updated_at = ${now}
          where id = ${input.taskId}
        `;
      }
      return this.mapProof(firstRow(rows)!);
    });
  }

  async getProof(id: string): Promise<ProofSubmission | null> {
    const rows = await this.sql`select * from marketing.proofs where id = ${id}`;
    const r = firstRow(rows);
    return r ? this.mapProof(r) : null;
  }

  async listProofs(
    filter?: { taskId?: string; verdict?: ProofVerdict } & PaginationFilter,
  ): Promise<ProofSubmission[]> {
    const { limit, offset } = normalizePagination(filter);
    const rows = await this.sql`
      select * from marketing.proofs
      where (${filter?.taskId ?? null}::text is null or task_id = ${filter?.taskId ?? null})
        and (${filter?.verdict ?? null}::text is null or verifier_verdict = ${filter?.verdict ?? null})
      order by (verifier_verdict = 'verified') desc, verified_at desc nulls last, created_at desc, id desc
      limit ${limit} offset ${offset}
    `;
    return allRows(rows).map((r) => this.mapProof(r));
  }

  async evaluateProof(proofId: string, opts: EvaluateProofOptions): Promise<EvaluateProofResult> {
    return this.sql.begin(async (tx) => {
      const lookup = firstRow(await tx`select task_id from marketing.proofs where id = ${proofId}`);
      if (!lookup) throw new Error(`Proof not found: ${proofId}`);
      const taskId = asStr(lookup.task_id);
      const tr = firstRow(
        await tx`select * from marketing.tasks where id = ${taskId} for update`,
      );
      if (!tr) throw new Error(`Task not found: ${taskId}`);
      const task = this.mapTask(tr);
      const lockedProof = firstRow(await tx`select * from marketing.proofs where id = ${proofId} for update`);
      if (!lockedProof) throw new Error(`Proof not found: ${proofId}`);
      const proof = this.mapProof(lockedProof);
      const payout = await this.findFiatPayout(tx, task.id);
      if (payout?.proof_id === proofId) {
        throw new PolicyViolationError("FIAT_PAYOUT_PROOF_FIXED", "inv_proof_required_before_payout", "The payout uses this verified proof.");
      }

      const human = task.assigneeHumanId ? await this.getHuman(task.assigneeHumanId, tx) : null;

      const incomingValidAge = validPersistableAge(opts.workerAge);
      const effectiveAge = task.tier === 4 && await this.hasMinorWorkerDecision(tx, human)
        ? null
        : minAgeReading(incomingValidAge, task.assigneeAgeYears, human?.lowestAge);
      const workerBanned = Boolean(opts.workerBanned || human?.banned);
      const decision = evaluateProofPolicy({
        proof,
        workerAge: effectiveAge,
        workerBanned,
        shiftDone: opts.shiftDone,
      });

      const now = new Date(this.clock.now());
      const notes =
        opts.verifierNotes ??
        (decision.approved
          ? "Approved by proved marketingPolicy.canApproveCreatorProof"
          : `Rejected: ${decision.reason ?? "proof_rejected"}`);

      const updatedPr = firstRow(await tx`
        update marketing.proofs set
          verifier_verdict = ${decision.approved ? "verified" : "rejected"},
          verifier_notes = ${notes},
          verified_at = ${decision.approved ? now : null}
        where id = ${proofId}
        returning *
      `)!;

      const immutableTerminal = task.status === "paid" || task.status === "cancelled" || payout !== undefined;
      if (immutableTerminal) {
        return {
          proof: this.mapProof(updatedPr),
          task,
          approved: decision.approved,
          ...(decision.reason ? { reason: decision.reason } : {}),
        };
      }

      // C-04 / H-05: Never persist -1 into worker_age_years CHECK(0..120); store null when unknown.
      const persistAge = minAgeReading(task.assigneeAgeYears, incomingValidAge, human?.lowestAge);
      let hasVerifiedProof = decision.approved;
      if (!hasVerifiedProof && !workerBanned && isAdultReading(effectiveAge)) {
        const verifiedCheck = firstRow(await tx`
          select 1 as ok from marketing.proofs
          where task_id = ${task.id} and verifier_verdict = 'verified'
          limit 1
        `);
        hasVerifiedProof = Boolean(verifiedCheck);
      }
      const nextStatus: TaskStatus = hasVerifiedProof
        ? task.status === "payout_queued"
          ? "payout_queued"
          : "proof_verified"
        : "disputed";
      const updatedTr = firstRow(await tx`
        update marketing.tasks set
          worker_age_years = ${persistAge},
          proof_verified = ${hasVerifiedProof},
          status = ${nextStatus},
          updated_at = ${now}
        where id = ${task.id}
        returning *
      `)!;

      return {
        proof: this.mapProof(updatedPr),
        task: this.mapTask(updatedTr),
        approved: decision.approved,
        ...(decision.reason ? { reason: decision.reason } : {}),
      };
    });
  }

  async createOutreachMessage(input: CreateOutreachInput): Promise<OutreachMessage> {
    return this.sql.begin(async (tx) => {
      const cr = firstRow(
        await tx`select risk_dial from marketing.campaigns where id = ${input.campaignId}`,
      );
      if (!cr) throw new Error(`Campaign not found: ${input.campaignId}`);
      const hr = firstRow(
        await tx`select * from marketing.humans where id = ${input.humanId} for update`,
      );
      if (!hr) throw new Error(`Human not found: ${input.humanId}`);
      const human = this.mapHuman(hr);

      let account: ChannelAccount | null = null;
      if (input.channelAccountId) {
        const ar = firstRow(
          await tx`select * from marketing.channels_and_accounts where id = ${input.channelAccountId} for update`,
        );
        if (ar) account = this.mapChannelAccount(ar);
      }

      const sentToday = account ? account.sentToday : human.dailySendsToday;
      const dailyOutreachCap =
        input.dailyOutreachCap ?? account?.dailyOutreachCap ?? DEFAULT_DAILY_OUTREACH_CAP;
      const phoneHash = input.phoneHash?.trim() || asOptStr(hr.phone_hash);
      const globallySuppressed = phoneHash
        ? await isGloballySuppressedPhoneHash(tx, phoneHash)
        : false;
      const decision = evaluateOutreachPolicy({
        human: globallySuppressed ? { ...human, stopped: true } : human,
        lockdown: asStr(cr.risk_dial) === "lockdown",
        leakCheckPass: input.leakCheckPass,
        sentToday,
        dailyOutreachCap,
      });

      const status: OutreachStatus = decision.allowed
        ? (input.desiredStatus ?? "queued")
        : (decision.blockedStatus ?? "blocked_policy");

      const id = input.id ?? this.idGen();
      const now = new Date(this.clock.now());
      const bodyText = input.bodySummary.trim().length > 0 ? input.bodySummary : "(empty)";
      const direction: OutreachDirection = input.direction ?? "outbound";
      const r = firstRow(await tx`
        insert into marketing.outreach_messages (
          id, campaign_id, agent_id, human_id, channel, tier, direction,
          template_id, subject, body_text, leak_check_pass, external_message_id,
          gmail_recipient, status, sent_at, created_at
        ) values (
          ${id}, ${input.campaignId}, ${input.agentId}, ${input.humanId},
          ${input.channel}, ${input.tier}, ${direction},
          ${`ch:${input.channel}`}, ${input.subject ?? null}, ${bodyText},
          ${input.leakCheckPass}, ${input.externalRef ?? null},
          ${input.gmailRecipient ?? null}, ${status}, ${status === "sent" || status === "delivered" ? now : null}, ${now}
        ) returning *
      `)!;

      if (status === "sent" || status === "delivered") {
        await tx`
          update marketing.humans set
            daily_sends_today = daily_sends_today + 1,
            last_contacted_at = ${now},
            updated_at = ${now}
          where id = ${human.id}
        `;
        if (account) {
          await tx`
            update marketing.channels_and_accounts set
              posts_today = posts_today + 1,
              updated_at = ${now}
            where id = ${account.id}
          `;
        }
      }

      return this.mapOutreach(r);
    });
  }

  async getOutreachMessage(id: string): Promise<OutreachMessage | null> {
    const row = firstRow(await this.sql`select * from marketing.outreach_messages where id = ${id}`);
    return row ? this.mapOutreach(row) : null;
  }

  async getOutreachMessageByExternalRef(externalRef: string): Promise<OutreachMessage | null> {
    const trimmed = externalRef.trim();
    if (!trimmed) return null;
    const candidates = [trimmed];
    if (trimmed.startsWith("gmail:thread:")) {
      const bare = trimmed.slice("gmail:thread:".length).trim();
      if (bare) candidates.push(bare);
    } else {
      candidates.push(`gmail:thread:${trimmed}`);
    }
    const row = firstRow(await this.sql`
      select * from marketing.outreach_messages
      where external_message_id = any(${candidates}::text[])
      order by created_at desc
      limit 1
    `);
    return row ? this.mapOutreach(row) : null;
  }

  async transitionGmailDraft(
    id: string,
    from: GmailDraftStatus,
    to: GmailDraftStatus | "blocked_stop" | "blocked_policy",
    openingBefore?: Date,
  ): Promise<OutreachMessage | null> {
    if (to !== "blocked_stop" && to !== "blocked_policy") {
      if (
        !canTransitionGmailDraftStatus(from, to, {
          draftVerified: from === "gmail_opening" && to === "gmail_review",
          recoveryElapsed: from === "gmail_opening" && to === "gmail_pending",
          partialDiscarded: from === "gmail_uncertain" && to === "gmail_pending",
        })
      ) {
        return null;
      }
    }
    const claimedAt = to === "gmail_opening" ? new Date(this.clock.now()) : null;
    const row = firstRow(await this.sql`
      update marketing.outreach_messages
      set status = ${to}, gmail_opening_at = ${claimedAt}
      where id = ${id} and status = ${from}
        and (${openingBefore ?? null}::timestamptz is null or gmail_opening_at <= ${openingBefore ?? null})
      returning *
    `);
    return row ? this.mapOutreach(row) : null;
  }

  async finishGmailDraft(
    id: string,
    outcome: "sent" | "discarded",
    expectedStatus: GmailDiscardStatus = "gmail_review",
    externalRef?: string | null,
  ): Promise<OutreachMessage | null> {
    const targetState = outcome === "discarded" ? "gmail_discarded" : "sent";
    if (
      !canTransitionGmailDraftStatus(expectedStatus, targetState, {
        partialDiscarded: outcome === "discarded" && expectedStatus === "gmail_uncertain",
        operatorConfirmedSend: outcome === "sent",
      })
    ) {
      return null;
    }
    return this.sql.begin(async (tx) => {
      if (outcome === "discarded") {
        const row = firstRow(await tx`
          update marketing.outreach_messages set status = 'gmail_discarded'
          where id = ${id} and status = ${expectedStatus} returning *
        `);
        return row ? this.mapOutreach(row) : null;
      }
      if (expectedStatus !== "gmail_review") return null;
      const now = new Date(this.clock.now());
      const existingRow = firstRow(await tx`
        select * from marketing.outreach_messages
        where id = ${id} and status = 'gmail_review'
        for update
      `);
      if (!existingRow) return null;
      const existingMsg = this.mapOutreach(existingRow);
      const hr = firstRow(await tx`
        select * from marketing.humans where id = ${existingMsg.humanId} for update
      `);
      if (!hr) throw new Error("Missing human for Gmail send confirmation");
      const human = this.mapHuman(hr);
      const cr = firstRow(await tx`
        select risk_dial from marketing.campaigns where id = ${existingMsg.campaignId}
      `);
      const phoneHash = asOptStr(hr.phone_hash);
      const phoneSuppressed = phoneHash
        ? await isGloballySuppressedPhoneHash(tx, phoneHash)
        : false;
      const hashSuppressed = Boolean(firstRow(await tx`
        select 1 as ok from marketing.contact_suppression where contact_hash = ${human.handleOrEmailHmac} limit 1
      `));
      if (human.stopped || human.banned || phoneSuppressed || hashSuppressed) {
        await tx`
          update marketing.outreach_messages set status = 'blocked_stop' where id = ${id}
        `;
        return null;
      }
      if (asStr(cr?.risk_dial) === "lockdown") {
        await tx`
          update marketing.outreach_messages set status = 'blocked_policy' where id = ${id}
        `;
        return null;
      }
      const resolvedRef = externalRef?.trim() || `gmail:operator-confirmed:${id}`;
      const row = firstRow(await tx`
        update marketing.outreach_messages
        set status = 'sent', external_message_id = ${resolvedRef}, sent_at = ${now}
        where id = ${id} returning *
      `);
      if (!row) return null;
      const msg = this.mapOutreach(row);
      await tx`
        update marketing.humans
        set daily_sends_today = daily_sends_today + 1, last_contacted_at = ${now}, updated_at = ${now}
        where id = ${msg.humanId}
      `;
      await tx`
        insert into marketing.contact_touchpoints (id, contact_hash, campaign_id, surface, is_cold, replied, touched_at)
        values (${this.idGen()}, ${human.handleOrEmailHmac}, ${msg.campaignId}, 'outreach', false, false, ${now})
      `;
      return msg;
    });
  }

  async listOutreachMessages(filter?: OutreachMessageFilter): Promise<OutreachMessage[]> {
    const { limit, offset } = normalizePagination(filter);
    const analyticsFilter = filter?.forAnalytics ? this.sql`and ${reportableOutreach(this.sql)}` : this.sql``;
    const sortTime = filter?.forAnalytics
      ? this.sql`case when gmail_recipient is not null then coalesce(sent_at, created_at) else created_at end`
      : this.sql`created_at`;
    const rows = await this.sql`
      select * from marketing.outreach_messages m
      where (${filter?.campaignId ?? null}::text is null or campaign_id = ${filter?.campaignId ?? null})
        and (${filter?.humanId ?? null}::text is null or human_id = ${filter?.humanId ?? null})
        and (${filter?.agentId ?? null}::text is null or agent_id = ${filter?.agentId ?? null})
        and (${filter?.status ?? null}::text is null or status = ${filter?.status ?? null})
        ${analyticsFilter}
      order by ${sortTime} desc
      limit ${limit} offset ${offset}
    `;
    return allRows(rows).map((r) => this.mapOutreach(r));
  }

  async reserveOutreachSend(
    id: string,
    opts?: ReserveOutreachSendOptions,
  ): Promise<ReserveOutreachSendResult> {
    return this.sql.begin(async (tx) => {
      const existingRow = firstRow(
        await tx`select * from marketing.outreach_messages where id = ${id} for update`,
      );
      if (!existingRow) throw new Error(`Outreach message not found: ${id}`);
      const existing = this.mapOutreach(existingRow);
      assertDispatchStatusUpdate(existing, "sent");

      if (existing.status === "blocked_stop" || existing.status === "blocked_policy") {
        return {
          allowed: false,
          outreach: existing,
          blockedStatus: existing.status,
          reason: existing.status,
        };
      }
      if (existing.status === "sent" || existing.status === "delivered") {
        return { allowed: true, outreach: existing };
      }
      if (existing.status === "queued" && existing.externalRef === OUTREACH_SEND_RESERVED_REF) {
        return { allowed: true, outreach: existing };
      }
      if (existing.status !== "queued") {
        return {
          allowed: false,
          outreach: existing,
          blockedStatus: "blocked_policy",
          reason: `unexpected_outreach_status_${existing.status}`,
        };
      }

      const cr = firstRow(
        await tx`select risk_dial from marketing.campaigns where id = ${existing.campaignId}`,
      );
      const lockIds = [...new Set([existing.humanId, ...(opts?.linkedHumanIds ?? [])])].sort();
      const humanRows = allRows(
        await tx`select * from marketing.humans where id = any(${lockIds}::text[]) order by id for update`,
      );
      const primaryRow = humanRows.find((r) => asStr(r.id) === existing.humanId);
      if (!cr || !primaryRow) throw new Error("Missing campaign or human for outreach send");

      let totalDailySendsToday = 0;
      let anyStopped = false;
      let anyBanned = false;
      for (const hr of humanRows) {
        const h = this.mapHuman(hr);
        totalDailySendsToday += h.dailySendsToday;
        if (h.banned) anyBanned = true;
        if (h.stopped) anyStopped = true;
        const phoneHash = asOptStr(hr.phone_hash);
        if (!anyStopped && phoneHash && (await isGloballySuppressedPhoneHash(tx, phoneHash))) {
          anyStopped = true;
        }
        if (!anyStopped && h.handleOrEmailHmac) {
          const supRow = firstRow(
            await tx`select 1 as ok from marketing.contact_suppression where contact_hash = ${h.handleOrEmailHmac} limit 1`,
          );
          if (supRow) anyStopped = true;
        }
      }

      const decision = evaluateOutreachPolicy({
        human: {
          stopped: anyStopped,
          banned: anyBanned,
          dailySendsToday: totalDailySendsToday,
        },
        lockdown: Boolean(opts?.lockdown || asStr(cr.risk_dial) === "lockdown"),
        leakCheckPass: existing.leakCheckPass,
        sentToday: totalDailySendsToday,
        dailyOutreachCap: opts?.dailyOutreachCap ?? DEFAULT_DAILY_OUTREACH_CAP,
      });
      if (!decision.allowed) {
        const blockedStatus = decision.blockedStatus ?? "blocked_policy";
        const r = firstRow(await tx`
          update marketing.outreach_messages
          set status = ${blockedStatus}
          where id = ${id}
          returning *
        `)!;
        return {
          allowed: false,
          outreach: this.mapOutreach(r),
          blockedStatus,
          reason: decision.reason,
        };
      }

      const now = new Date(this.clock.now());
      await tx`
        update marketing.humans set
          daily_sends_today = daily_sends_today + 1,
          last_contacted_at = ${now},
          updated_at = ${now}
        where id = ${existing.humanId}
      `;
      const r = firstRow(await tx`
        update marketing.outreach_messages
        set external_message_id = ${OUTREACH_SEND_RESERVED_REF}
        where id = ${id}
        returning *
      `)!;
      return { allowed: true, outreach: this.mapOutreach(r) };
    });
  }

  async updateOutreachStatus(
    id: string,
    status: OutreachStatus,
    externalRef?: string | null,
    dailyOutreachCap?: number,
  ): Promise<OutreachMessage> {
    return this.sql.begin(async (tx) => {
      const existingRow = firstRow(
        await tx`select * from marketing.outreach_messages where id = ${id} for update`,
      );
      if (!existingRow) throw new Error(`Outreach message not found: ${id}`);
      const existing = this.mapOutreach(existingRow);
      assertDispatchStatusUpdate(existing, status);
      const now = new Date(this.clock.now());
      const wasReserved =
        existing.status === "queued" && existing.externalRef === OUTREACH_SEND_RESERVED_REF;

      let finalStatus = status;
      const alreadySent = existing.status === "sent" || existing.status === "delivered";
      if (status === "sent" || status === "delivered") {
        const cr = firstRow(
          await tx`select risk_dial from marketing.campaigns where id = ${existing.campaignId}`,
        );
        const hr = firstRow(
          await tx`select * from marketing.humans where id = ${existing.humanId} for update`,
        );
        if (!cr || !hr) throw new Error("Missing campaign or human for outreach send");
        const human = this.mapHuman(hr);
        const phoneHash = asOptStr(hr.phone_hash);
        const globallySuppressed = phoneHash
          ? await isGloballySuppressedPhoneHash(tx, phoneHash)
          : false;
        const priorSends = wasReserved
          ? Math.max(0, human.dailySendsToday - 1)
          : human.dailySendsToday;
        const decision = evaluateOutreachPolicy({
          human: {
            ...(globallySuppressed ? { ...human, stopped: true } : human),
            dailySendsToday: priorSends,
          },
          lockdown: asStr(cr.risk_dial) === "lockdown",
          leakCheckPass: existing.leakCheckPass,
          sentToday: priorSends,
          dailyOutreachCap: dailyOutreachCap ?? DEFAULT_DAILY_OUTREACH_CAP,
        });
        if (!decision.allowed) {
          finalStatus = decision.blockedStatus ?? "blocked_policy";
        } else if (!alreadySent) {
          if (wasReserved) {
            await tx`
              update marketing.humans set
                last_contacted_at = ${now},
                updated_at = ${now}
              where id = ${human.id}
            `;
          } else {
            await tx`
              update marketing.humans set
                daily_sends_today = daily_sends_today + 1,
                last_contacted_at = ${now},
                updated_at = ${now}
              where id = ${human.id}
            `;
          }
          await tx`
            update marketing.channels_and_accounts set
              posts_today = posts_today + 1,
              updated_at = ${now}
            where id = (
              select id from marketing.channels_and_accounts
              where agent_id = ${existing.agentId}
                and platform = ${existing.channel}
                and status not in ('disabled', 'suspended', 'retired')
              order by created_at asc
              limit 1
            )
          `;
        }
      } else if (wasReserved) {
        await tx`select id from marketing.humans where id = ${existing.humanId} for update`;
        await tx`
          update marketing.humans set
            daily_sends_today = greatest(0, daily_sends_today - 1),
            updated_at = ${now}
          where id = ${existing.humanId}
        `;
      }

      const wasBlocked =
        (status === "sent" || status === "delivered") &&
        (finalStatus === "blocked_stop" || finalStatus === "blocked_policy");
      const nextExternalRef = wasBlocked
        ? (wasReserved ? (externalRef ?? null) : existing.externalRef)
        : externalRef !== undefined
          ? externalRef
          : wasReserved
            ? null
            : existing.externalRef;
      const nextSentAt =
        finalStatus === "sent" || finalStatus === "delivered"
          ? ((existingRow.sent_at as Date | null) ?? now)
          : (existingRow.sent_at as Date | null);

      const r = firstRow(await tx`
        update marketing.outreach_messages set
          status = ${finalStatus},
          external_message_id = ${nextExternalRef},
          sent_at = ${nextSentAt}
        where id = ${id}
        returning *
      `)!;
      return this.mapOutreach(r);
    });
  }

  async recordAttributionEvent(input: CreateAttributionEventInput): Promise<RecordedAttributionEvent> {
    const campaign = await this.getCampaign(input.campaignId);
    if (!campaign) throw new Error(`Campaign not found: ${input.campaignId}`);
    const now = new Date(this.clock.now());
    const count = input.count ?? 1;
    const meta = JSON.stringify(input.metadata ?? {});
    const isVerifiedOutcome = VERIFIED_OUTCOME_EVENT_KINDS.has(input.eventKind);
    const dedupeKey = input.dedupeKey?.trim() || null;
    return this.sql.begin(async (tx) => {
      const applyArmIncrement = async (): Promise<boolean> => {
        if (!input.armId || !isVerifiedOutcome) return false;
        const signupInc = input.eventKind === "signup_verified_adult" ? count : 0;
        const updatedArms = await tx`
          update marketing.bandit_arms set
            signups = signups + ${signupInc},
            verified_outcomes = verified_outcomes + ${count},
            updated_at = ${now}
          where id = ${input.armId}
          returning id
        `;
        return updatedArms.length > 0;
      };
      if (dedupeKey) {
        const rows = await tx`
          insert into marketing.attribution_events (
            campaign_id, task_id, arm_id, desire_lane, qr_batch_code, dedupe_key, app_id, city, event_type,
            count, is_adult_verified, metadata, occurred_at, created_at
          ) values (
            ${input.campaignId}, ${input.taskId ?? null}, ${input.armId ?? null},
            ${input.desireLane ?? campaign.desireLane ?? null},
            ${input.qrBatchCode ?? null}, ${dedupeKey}, ${input.appId},
            ${input.city ?? campaign.city}, ${input.eventKind},
            ${count}, ${isVerifiedOutcome}, ${meta}::text::jsonb, ${now}, ${now}
          )
          on conflict (dedupe_key) do nothing
          returning *
        `;
        const inserted = firstRow(rows);
        if (inserted) {
          const banditApplied = await applyArmIncrement();
          return { ...this.mapAttribution(inserted), replayed: false, banditApplied };
        }
        const existing = firstRow(
          await tx`select * from marketing.attribution_events where dedupe_key = ${dedupeKey} limit 1`,
        );
        if (existing) {
          return { ...this.mapAttribution(existing), replayed: true, banditApplied: true };
        }
      }
      const rows = await tx`
        insert into marketing.attribution_events (
          campaign_id, task_id, arm_id, desire_lane, qr_batch_code, dedupe_key, app_id, city, event_type,
          count, is_adult_verified, metadata, occurred_at, created_at
        ) values (
          ${input.campaignId}, ${input.taskId ?? null}, ${input.armId ?? null},
          ${input.desireLane ?? campaign.desireLane ?? null},
          ${input.qrBatchCode ?? null}, ${dedupeKey}, ${input.appId},
          ${input.city ?? campaign.city}, ${input.eventKind},
          ${count}, ${isVerifiedOutcome}, ${meta}::text::jsonb, ${now}, ${now}
        ) returning *
      `;
      const banditApplied = await applyArmIncrement();
      return { ...this.mapAttribution(firstRow(rows)!), replayed: false, banditApplied };
    });
  }

  async listAttributionEvents(
    filter?: {
      campaignId?: string;
      taskId?: string;
      qrBatchCode?: string;
      appId?: BrandAppId;
    } & PaginationFilter,
  ): Promise<AttributionEvent[]> {
    const { limit, offset } = normalizePagination(filter);
    const rows = await this.sql`
      select * from marketing.attribution_events
      where (${filter?.campaignId ?? null}::text is null or campaign_id = ${filter?.campaignId ?? null})
        and (${filter?.taskId ?? null}::text is null or task_id = ${filter?.taskId ?? null})
        and (${filter?.qrBatchCode ?? null}::text is null or qr_batch_code = ${filter?.qrBatchCode ?? null})
        and (${filter?.appId ?? null}::text is null or app_id = ${filter?.appId ?? null})
      order by created_at desc
      limit ${limit} offset ${offset}
    `;
    return allRows(rows).map((r) => this.mapAttribution(r));
  }

  async authorizeSpend(input: AuthorizeSpendInput): Promise<AuthorizeSpendResult> {
    try {
      return await this.sql.begin((tx) => this.authorizeSpendInTx(tx, input));
    } catch (err) {
      // C-02 / H-03: Graceful recovery if a concurrent unique conflict (23505) on idempotency_key occurs.
      if (isPgUniqueViolation(err)) {
        const existingEntry = firstRow(
          await this.sql`select * from marketing.budget_ledger where idempotency_key = ${input.idempotencyKey}`,
        );
        if (existingEntry) {
          const mapped = this.mapBudgetEntry(existingEntry);
          if (
            mapped.campaignId !== input.campaignId ||
            (mapped.taskId ?? null) !== (input.taskId ?? null) ||
            mapped.amountCents !== input.amountCents ||
            mapped.entryType !== input.entryType
          ) {
            throw new PolicyViolationError(
              "IDEMPOTENCY_KEY_CONFLICT",
              "inv_budget_never_exceeded",
              `Idempotency key '${input.idempotencyKey}' already used for a different spend payload.`,
            );
          }
          const campaign = await this.getCampaign(mapped.campaignId);
          if (campaign) {
            return {
              entry: mapped,
              campaign,
              replayed: true,
            };
          }
        }
      }
      throw err;
    }
  }

  async listBudgetEntries(
    filter?: {
      campaignId?: string;
      taskId?: string;
      entryType?: BudgetEntryType;
    } & PaginationFilter,
  ): Promise<BudgetEntry[]> {
    const { limit, offset } = normalizePagination(filter);
    const rows = await this.sql`
      select * from marketing.budget_ledger
      where (${filter?.campaignId ?? null}::text is null or campaign_id = ${filter?.campaignId ?? null})
        and (${filter?.taskId ?? null}::text is null or task_id = ${filter?.taskId ?? null})
        and (${filter?.entryType ?? null}::text is null or entry_type = ${filter?.entryType ?? null})
      order by created_at desc
      limit ${limit} offset ${offset}
    `;
    return allRows(rows).map((r) => this.mapBudgetEntry(r));
  }

  listBudgetLedger(
    filter?: {
      campaignId?: string;
      taskId?: string;
      entryType?: BudgetEntryType;
    } & PaginationFilter,
  ): Promise<BudgetEntry[]> {
    return this.listBudgetEntries(filter);
  }

  async upsertSlopCashHook(input: UpsertSlopCashHookInput): Promise<SlopCashHook> {
    const enabled = Boolean(input.enabled);
    const hookState: SlopCashHookState = enabled
      ? (input.hookState ?? "ready_for_sync")
      : "disabled_stub";
    const now = new Date(this.clock.now());
    const id = input.id ?? this.idGen();
    const hasRepoSlug = input.repoSlug !== undefined;
    const hasIssueNumber = input.issueNumber !== undefined;
    const hasVaultChain = input.vaultChain !== undefined;
    const hasExternalTxHash = input.externalTxHash !== undefined;
    const rows = await this.sql`
      insert into marketing.slop_cash_hooks (
        id, task_id, repo_slug, issue_number, vault_chain,
        estimated_usdc_cents, enabled, hook_state, external_tx_hash,
        created_at, updated_at
      ) values (
        ${id}, ${input.taskId}, ${input.repoSlug ?? DEFAULT_SLOP_CASH_REPO},
        ${input.issueNumber ?? null}, ${input.vaultChain ?? DEFAULT_SLOP_CASH_CHAIN},
        ${input.estimatedUsdcCents}, ${enabled}, ${hookState},
        ${enabled ? (input.externalTxHash ?? null) : null}, ${now}, ${now}
      )
      on conflict (task_id) do update set
        repo_slug = case when ${hasRepoSlug} then excluded.repo_slug else marketing.slop_cash_hooks.repo_slug end,
        issue_number = case when ${hasIssueNumber} then excluded.issue_number else marketing.slop_cash_hooks.issue_number end,
        vault_chain = case when ${hasVaultChain} then excluded.vault_chain else marketing.slop_cash_hooks.vault_chain end,
        estimated_usdc_cents = excluded.estimated_usdc_cents,
        enabled = excluded.enabled,
        hook_state = excluded.hook_state,
        external_tx_hash = case
          when not ${enabled} then null
          when ${hasExternalTxHash} then excluded.external_tx_hash
          else marketing.slop_cash_hooks.external_tx_hash
        end,
        updated_at = excluded.updated_at
      returning *
    `;
    return this.mapSlopCashHook(firstRow(rows)!);
  }

  async getSlopCashHookByTask(taskId: string): Promise<SlopCashHook | null> {
    const rows = await this.sql`select * from marketing.slop_cash_hooks where task_id = ${taskId}`;
    const r = firstRow(rows);
    return r ? this.mapSlopCashHook(r) : null;
  }

  async listSlopCashHooks(filter?: PaginationFilter): Promise<SlopCashHook[]> {
    const { limit, offset } = normalizePagination(filter);
    const rows = await this.sql`
      select * from marketing.slop_cash_hooks
      order by created_at desc
      limit ${limit} offset ${offset}
    `;
    return allRows(rows).map((r) => this.mapSlopCashHook(r));
  }

  // ---- Pass-2 CRUD (Postgres) ----

  async upsertBanditArm(input: UpsertBanditArmInput): Promise<BanditArm> {
    const id = input.id ?? this.idGen();
    const now = new Date(this.clock.now());
    const hasDesireLane = input.desireLane !== undefined;
    const hasAlpha = input.alpha !== undefined;
    const hasBeta = input.beta !== undefined;
    const hasWeight = input.weight !== undefined;
    const hasSpend = input.spendCents !== undefined;
    const hasSignups = input.signups !== undefined;
    const hasVerifiedOutcomes = input.verifiedOutcomes !== undefined;
    const hasStopEvents = input.stopEvents !== undefined;
    const hasTotalContacts = input.totalContacts !== undefined;
    const hasStatus = input.status !== undefined;
    const rows = await this.sql`
      insert into marketing.bandit_arms (
        id, campaign_id, arm_key, label, track, desire_lane, alpha, beta, weight,
        spend_cents, signups, verified_outcomes, stop_events, total_contacts, status, updated_at
      ) values (
        ${id}, ${input.campaignId}, ${input.armKey}, ${input.label}, ${input.track},
        ${input.desireLane ?? null},
        ${input.alpha ?? 1}, ${input.beta ?? 1}, ${input.weight ?? 0},
        ${input.spendCents ?? 0}, ${input.signups ?? 0}, ${input.verifiedOutcomes ?? 0},
        ${input.stopEvents ?? 0}, ${input.totalContacts ?? 0}, ${input.status ?? "active"}, ${now}
      )
      on conflict (campaign_id, arm_key) do update set
        label = excluded.label,
        track = excluded.track,
        desire_lane = case when ${hasDesireLane} then excluded.desire_lane else marketing.bandit_arms.desire_lane end,
        alpha = case when ${hasAlpha} then excluded.alpha else marketing.bandit_arms.alpha end,
        beta = case when ${hasBeta} then excluded.beta else marketing.bandit_arms.beta end,
        weight = case when ${hasWeight} then excluded.weight else marketing.bandit_arms.weight end,
        spend_cents = case when ${hasSpend} then excluded.spend_cents else marketing.bandit_arms.spend_cents end,
        signups = case when ${hasSignups} then excluded.signups else marketing.bandit_arms.signups end,
        verified_outcomes = case when ${hasVerifiedOutcomes} then excluded.verified_outcomes else marketing.bandit_arms.verified_outcomes end,
        stop_events = case when ${hasStopEvents} then excluded.stop_events else marketing.bandit_arms.stop_events end,
        total_contacts = case when ${hasTotalContacts} then excluded.total_contacts else marketing.bandit_arms.total_contacts end,
        status = case when ${hasStatus} then excluded.status else marketing.bandit_arms.status end,
        updated_at = excluded.updated_at
      returning *
    `;
    return this.mapBanditArm(firstRow(rows)!);
  }

  async getBanditArm(id: string): Promise<BanditArm | null> {
    const rows = await this.sql`select * from marketing.bandit_arms where id = ${id}`;
    const r = firstRow(rows);
    return r ? this.mapBanditArm(r) : null;
  }

  async listBanditArms(
    filter?: string | ({ campaignId?: string; status?: BanditArmStatus } & PaginationFilter),
  ): Promise<BanditArm[]> {
    const normalized = typeof filter === "string" ? { campaignId: filter } : filter;
    const { limit, offset } = normalizePagination(normalized);
    const rows = await this.sql`
      select * from marketing.bandit_arms
      where (${normalized?.campaignId ?? null}::text is null or campaign_id = ${normalized?.campaignId ?? null})
        and (${normalized?.status ?? null}::text is null or status = ${normalized?.status ?? null})
      order by weight desc, arm_key asc
      limit ${limit} offset ${offset}
    `;
    return allRows(rows).map((r) => this.mapBanditArm(r));
  }

  async updateBanditArm(id: string, patch: UpdateBanditArmInput): Promise<BanditArm> {
    return this.sql.begin(async (tx) => {
      const existingRow = firstRow(
        await tx`select * from marketing.bandit_arms where id = ${id} for update`,
      );
      if (!existingRow) throw new Error(`Bandit arm not found: ${id}`);
      const existing = this.mapBanditArm(existingRow);
      const now = new Date(this.clock.now());
      const rows = await tx`
        update marketing.bandit_arms set
          label = ${patch.label ?? existing.label},
          desire_lane = ${patch.desireLane !== undefined ? patch.desireLane : (existing.desireLane ?? null)},
          alpha = ${patch.alpha ?? existing.alpha},
          beta = ${patch.beta ?? existing.beta},
          weight = ${patch.weight ?? existing.weight},
          spend_cents = ${patch.spendCents ?? existing.spendCents},
          signups = ${patch.signups ?? existing.signups},
          verified_outcomes = ${patch.verifiedOutcomes ?? existing.verifiedOutcomes ?? 0},
          stop_events = ${patch.stopEvents ?? existing.stopEvents},
          total_contacts = ${patch.totalContacts ?? existing.totalContacts},
          status = ${patch.status ?? existing.status},
          updated_at = ${now}
        where id = ${id}
        returning *
      `;
      return this.mapBanditArm(firstRow(rows)!);
    });
  }

  async createBdDeal(input: CreateBdDealInput): Promise<BdDealRecord> {
    const campaign = await this.getCampaign(input.campaignId);
    if (!campaign) throw new Error(`Campaign not found: ${input.campaignId}`);
    const id = input.id ?? this.idGen();
    const now = new Date(this.clock.now());
    const auditDueAt = input.auditDueAt ? new Date(input.auditDueAt) : null;
    const rows = await this.sql`
      insert into marketing.bd_deals (
        id, campaign_id, city, desire_lane, venue_name, vertical, contact_email, business_phone,
        stage, offered_cents, phone_callback_verified, contract_hash, qr_batch_id,
        notes, audit_due_at, created_at, updated_at
      ) values (
        ${id}, ${input.campaignId}, ${input.city ?? campaign.city}, ${input.desireLane ?? campaign.desireLane ?? null},
        ${input.venueName}, ${input.vertical}, ${input.contactEmail ?? null}, ${input.businessPhone ?? null},
        ${input.stage ?? "prospect"}, ${input.offeredCents ?? 0},
        ${input.phoneCallbackVerified ?? false}, ${input.contractHash ?? null},
        ${input.qrBatchId ?? null}, ${input.notes ?? null}, ${auditDueAt}, ${now}, ${now}
      ) returning *
    `;
    return this.mapBdDeal(firstRow(rows)!);
  }

  async getBdDeal(id: string): Promise<BdDealRecord | null> {
    const rows = await this.sql`select * from marketing.bd_deals where id = ${id}`;
    const r = firstRow(rows);
    return r ? this.mapBdDeal(r) : null;
  }

  async listBdDeals(
    filter?: { campaignId?: string; city?: string; stage?: BdDealStage } & PaginationFilter,
  ): Promise<BdDealRecord[]> {
    const { limit, offset } = normalizePagination(filter);
    const rows = await this.sql`
      select * from marketing.bd_deals
      where (${filter?.campaignId ?? null}::text is null or campaign_id = ${filter?.campaignId ?? null})
        and (${filter?.city ?? null}::text is null or city = ${filter?.city ?? null})
        and (${filter?.stage ?? null}::text is null or stage = ${filter?.stage ?? null})
      order by updated_at desc
      limit ${limit} offset ${offset}
    `;
    return allRows(rows).map((r) => this.mapBdDeal(r));
  }

  async updateBdDeal(id: string, patch: UpdateBdDealInput): Promise<BdDealRecord> {
    return this.sql.begin(async (tx) => {
      const existingRow = firstRow(
        await tx`select * from marketing.bd_deals where id = ${id} for update`,
      );
      if (!existingRow) throw new Error(`BD deal not found: ${id}`);
      const existing = this.mapBdDeal(existingRow);
      const now = new Date(this.clock.now());
      const nextAuditDueAt =
        patch.auditDueAt !== undefined
          ? (patch.auditDueAt ? new Date(patch.auditDueAt) : null)
          : (existing.auditDueAt ? new Date(existing.auditDueAt) : null);
      const rows = await tx`
        update marketing.bd_deals set
          desire_lane = ${patch.desireLane !== undefined ? patch.desireLane : (existing.desireLane ?? null)},
          venue_name = ${patch.venueName ?? existing.venueName},
          vertical = ${patch.vertical ?? existing.vertical},
          contact_email = ${patch.contactEmail !== undefined ? patch.contactEmail : existing.contactEmail},
          business_phone = ${patch.businessPhone !== undefined ? patch.businessPhone : existing.businessPhone},
          stage = ${patch.stage ?? existing.stage},
          offered_cents = ${patch.offeredCents ?? existing.offeredCents},
          phone_callback_verified = ${patch.phoneCallbackVerified ?? existing.phoneCallbackVerified},
          contract_hash = ${patch.contractHash !== undefined ? patch.contractHash : existing.contractHash},
          qr_batch_id = ${patch.qrBatchId !== undefined ? patch.qrBatchId : existing.qrBatchId},
          notes = ${patch.notes !== undefined ? patch.notes : existing.notes},
          audit_due_at = ${nextAuditDueAt},
          updated_at = ${now}
        where id = ${id}
        returning *
      `;
      return this.mapBdDeal(firstRow(rows)!);
    });
  }

  async listDueBdAudits(
    nowIso?: string,
    filter?: { campaignId?: string; city?: string } & PaginationFilter,
  ): Promise<BdDealRecord[]> {
    const cutoff = new Date(nowIso ?? isoNow(this.clock));
    const { limit, offset } = normalizePagination(filter);
    const rows = await this.sql`
      select * from marketing.bd_deals
      where stage in ('kit_shipped', 'live')
        and audit_due_at is not null
        and audit_due_at <= ${cutoff}
        and (${filter?.campaignId ?? null}::text is null or campaign_id = ${filter?.campaignId ?? null})
        and (${filter?.city ?? null}::text is null or city = ${filter?.city ?? null})
      order by audit_due_at asc
      limit ${limit} offset ${offset}
    `;
    return allRows(rows).map((r) => this.mapBdDeal(r));
  }

  async createQrBatch(input: CreateQrBatchInput): Promise<QrBatch> {
    const campaign = await this.getCampaign(input.campaignId);
    if (!campaign) throw new Error(`Campaign not found: ${input.campaignId}`);
    const id = input.id ?? this.idGen();
    const now = new Date(this.clock.now());
    const rows = await this.sql`
      insert into marketing.qr_batches (
        id, campaign_id, city, batch_code, destination_url, dub_link_id,
        print_qty, assigned_to_type, assigned_to_id, scans, verified_signups, created_at
      ) values (
        ${id}, ${input.campaignId}, ${input.city ?? campaign.city}, ${input.batchCode},
        ${input.destinationUrl}, ${input.dubLinkId ?? null}, ${input.printQty ?? 0},
        ${input.assignedToType ?? null}, ${input.assignedToId ?? null},
        ${input.scans ?? 0}, ${input.verifiedSignups ?? 0}, ${now}
      ) returning *
    `;
    return this.mapQrBatch(firstRow(rows)!);
  }

  async getQrBatch(id: string): Promise<QrBatch | null> {
    const rows = await this.sql`select * from marketing.qr_batches where id = ${id}`;
    const r = firstRow(rows);
    return r ? this.mapQrBatch(r) : null;
  }

  async getQrBatchByCode(batchCode: string): Promise<QrBatch | null> {
    const rows = await this.sql`select * from marketing.qr_batches where lower(batch_code) = lower(${batchCode.trim()})`;
    const r = firstRow(rows);
    return r ? this.mapQrBatch(r) : null;
  }

  async listQrBatches(
    filter?: {
      campaignId?: string;
      city?: string;
      assignedToType?: QrBatchAssigneeType;
    } & PaginationFilter,
  ): Promise<QrBatch[]> {
    const { limit, offset } = normalizePagination(filter);
    const rows = await this.sql`
      select * from marketing.qr_batches
      where (${filter?.campaignId ?? null}::text is null or campaign_id = ${filter?.campaignId ?? null})
        and (${filter?.city ?? null}::text is null or city = ${filter?.city ?? null})
        and (${filter?.assignedToType ?? null}::text is null or assigned_to_type = ${filter?.assignedToType ?? null})
      order by created_at desc
      limit ${limit} offset ${offset}
    `;
    return allRows(rows).map((r) => this.mapQrBatch(r));
  }

  async updateQrBatch(id: string, patch: UpdateQrBatchInput): Promise<QrBatch> {
    return this.sql.begin(async (tx) => {
      const existingRow = firstRow(
        await tx`select * from marketing.qr_batches where id = ${id} for update`,
      );
      if (!existingRow) throw new Error(`QR batch not found: ${id}`);
      const existing = this.mapQrBatch(existingRow);
      const rows = await tx`
        update marketing.qr_batches set
          destination_url = ${patch.destinationUrl ?? existing.destinationUrl},
          dub_link_id = ${patch.dubLinkId !== undefined ? patch.dubLinkId : existing.dubLinkId},
          print_qty = ${patch.printQty ?? existing.printQty},
          assigned_to_type = ${patch.assignedToType !== undefined ? patch.assignedToType : existing.assignedToType},
          assigned_to_id = ${patch.assignedToId !== undefined ? patch.assignedToId : existing.assignedToId},
          scans = ${patch.scans ?? existing.scans},
          verified_signups = ${patch.verifiedSignups ?? existing.verifiedSignups}
        where id = ${id}
        returning *
      `;
      return this.mapQrBatch(firstRow(rows)!);
    });
  }

  async createVipProspect(input: CreateVipProspectInput): Promise<VipProspect> {
    const campaign = await this.getCampaign(input.campaignId);
    if (!campaign) throw new Error(`Campaign not found: ${input.campaignId}`);
    const id = input.id ?? this.idGen();
    const now = new Date(this.clock.now());
    const rows = await this.sql`
      insert into marketing.vip_prospects (
        id, campaign_id, city, desire_lane, name, archetype, organization, public_source,
        source_url, prestige_score, contact_email, invite_draft, status,
        created_at, updated_at
      ) values (
        ${id}, ${input.campaignId}, ${input.city ?? campaign.city}, ${input.desireLane ?? campaign.desireLane ?? null},
        ${input.name}, ${input.archetype}, ${input.organization ?? null}, ${input.publicSource},
        ${input.sourceUrl ?? null}, ${input.prestigeScore ?? 0},
        ${input.contactEmail ?? null}, ${input.inviteDraft ?? null},
        ${input.status ?? "discovered"}, ${now}, ${now}
      ) returning *
    `;
    return this.mapVipProspect(firstRow(rows)!);
  }

  async getVipProspect(id: string): Promise<VipProspect | null> {
    const rows = await this.sql`select * from marketing.vip_prospects where id = ${id}`;
    const r = firstRow(rows);
    return r ? this.mapVipProspect(r) : null;
  }

  async listVipProspects(
    filter?: {
      campaignId?: string;
      city?: string;
      archetype?: string;
      status?: VipProspectStatus;
    } & PaginationFilter,
  ): Promise<VipProspect[]> {
    const { limit, offset } = normalizePagination(filter);
    const rows = await this.sql`
      select * from marketing.vip_prospects
      where (${filter?.campaignId ?? null}::text is null or campaign_id = ${filter?.campaignId ?? null})
        and (${filter?.city ?? null}::text is null or city = ${filter?.city ?? null})
        and (${filter?.archetype ?? null}::text is null or archetype = ${filter?.archetype ?? null})
        and (${filter?.status ?? null}::text is null or status = ${filter?.status ?? null})
      order by prestige_score desc, updated_at desc
      limit ${limit} offset ${offset}
    `;
    return allRows(rows).map((r) => this.mapVipProspect(r));
  }

  async updateVipProspect(id: string, patch: UpdateVipProspectInput): Promise<VipProspect> {
    return this.sql.begin(async (tx) => {
      const existingRow = firstRow(
        await tx`select * from marketing.vip_prospects where id = ${id} for update`,
      );
      if (!existingRow) throw new Error(`VIP prospect not found: ${id}`);
      const existing = this.mapVipProspect(existingRow);
      const now = new Date(this.clock.now());
      const rows = await tx`
        update marketing.vip_prospects set
          name = ${patch.name ?? existing.name},
          desire_lane = ${patch.desireLane !== undefined ? patch.desireLane : (existing.desireLane ?? null)},
          archetype = ${patch.archetype ?? existing.archetype},
          organization = ${patch.organization !== undefined ? patch.organization : existing.organization},
          source_url = ${patch.sourceUrl !== undefined ? patch.sourceUrl : existing.sourceUrl},
          prestige_score = ${patch.prestigeScore ?? existing.prestigeScore},
          contact_email = ${patch.contactEmail !== undefined ? patch.contactEmail : existing.contactEmail},
          invite_draft = ${patch.inviteDraft !== undefined ? patch.inviteDraft : existing.inviteDraft},
          status = ${patch.status ?? existing.status},
          updated_at = ${now}
        where id = ${id}
        returning *
      `;
      return this.mapVipProspect(firstRow(rows)!);
    });
  }

  async createVideoAsset(input: CreateVideoAssetInput): Promise<VideoAssetRecord> {
    const campaign = await this.getCampaign(input.campaignId);
    if (!campaign) throw new Error(`Campaign not found: ${input.campaignId}`);
    const id = input.id ?? this.idGen();
    const now = new Date(this.clock.now());
    const rows = await this.sql`
      insert into marketing.video_assets (
        id, campaign_id, agent_id, desire_lane, title, hook, script, stage, video_url,
        platform, views, retention_3s_pct, signups, ftc_disclosed, sponsored,
        created_at, updated_at
      ) values (
        ${id}, ${input.campaignId}, ${input.agentId ?? null}, ${input.desireLane ?? campaign.desireLane ?? null},
        ${input.title}, ${input.hook}, ${input.script}, ${input.stage ?? "trend"},
        ${input.videoUrl ?? null}, ${input.platform ?? null},
        ${input.views ?? 0}, ${input.retention3sPct ?? 0}, ${input.signups ?? 0},
        ${input.ftcDisclosed ?? false}, ${input.sponsored ?? true}, ${now}, ${now}
      ) returning *
    `;
    return this.mapVideoAsset(firstRow(rows)!);
  }

  async getVideoAsset(id: string): Promise<VideoAssetRecord | null> {
    const rows = await this.sql`select * from marketing.video_assets where id = ${id}`;
    const r = firstRow(rows);
    return r ? this.mapVideoAsset(r) : null;
  }

  async listVideoAssets(
    filter?: { campaignId?: string; agentId?: string; stage?: VideoAssetStage } & PaginationFilter,
  ): Promise<VideoAssetRecord[]> {
    const { limit, offset } = normalizePagination(filter);
    const rows = await this.sql`
      select * from marketing.video_assets
      where (${filter?.campaignId ?? null}::text is null or campaign_id = ${filter?.campaignId ?? null})
        and (${filter?.agentId ?? null}::text is null or agent_id = ${filter?.agentId ?? null})
        and (${filter?.stage ?? null}::text is null or stage = ${filter?.stage ?? null})
      order by updated_at desc
      limit ${limit} offset ${offset}
    `;
    return allRows(rows).map((r) => this.mapVideoAsset(r));
  }

  async updateVideoAsset(id: string, patch: UpdateVideoAssetInput): Promise<VideoAssetRecord> {
    return this.sql.begin(async (tx) => {
      const existingRow = firstRow(
        await tx`select * from marketing.video_assets where id = ${id} for update`,
      );
      if (!existingRow) throw new Error(`Video asset not found: ${id}`);
      const existing = this.mapVideoAsset(existingRow);
      const now = new Date(this.clock.now());
      const rows = await tx`
        update marketing.video_assets set
          agent_id = ${patch.agentId !== undefined ? patch.agentId : existing.agentId},
          desire_lane = ${patch.desireLane !== undefined ? patch.desireLane : (existing.desireLane ?? null)},
          title = ${patch.title ?? existing.title},
          hook = ${patch.hook ?? existing.hook},
          script = ${patch.script ?? existing.script},
          stage = ${patch.stage ?? existing.stage},
          video_url = ${patch.videoUrl !== undefined ? patch.videoUrl : existing.videoUrl},
          platform = ${patch.platform !== undefined ? patch.platform : existing.platform},
          views = ${patch.views ?? existing.views},
          retention_3s_pct = ${patch.retention3sPct ?? existing.retention3sPct},
          signups = ${patch.signups ?? existing.signups},
          ftc_disclosed = ${patch.ftcDisclosed ?? existing.ftcDisclosed},
          sponsored = ${patch.sponsored !== undefined ? patch.sponsored : (existing.sponsored ?? true)},
          updated_at = ${now}
        where id = ${id}
        returning *
      `;
      return this.mapVideoAsset(firstRow(rows)!);
    });
  }

  async createAntiFraudClaim(input: CreateAntiFraudClaimInput): Promise<AntiFraudClaim> {
    const id = input.id ?? this.idGen();
    const now = new Date(this.clock.now());
    const rows = await this.sql`
      insert into marketing.antifraud_claims (
        id, campaign_id, person_key, worker_id, task_id, phone_line_type,
        media_hash, cluster_id, vesting_tier, amount_cents, status, reason, created_at
      ) values (
        ${id}, ${input.campaignId}, ${input.personKey}, ${input.workerId ?? null},
        ${input.taskId ?? null}, ${input.phoneLineType ?? "unknown"},
        ${input.mediaHash ?? null}, ${input.clusterId ?? null},
        ${input.vestingTier ?? 1}, ${input.amountCents},
        ${input.status ?? "vesting"}, ${input.reason ?? null}, ${now}
      ) returning *
    `;
    return this.mapAntiFraudClaim(firstRow(rows)!);
  }

  async getAntiFraudClaim(id: string): Promise<AntiFraudClaim | null> {
    const rows = await this.sql`select * from marketing.antifraud_claims where id = ${id}`;
    const r = firstRow(rows);
    return r ? this.mapAntiFraudClaim(r) : null;
  }

  async listAntiFraudClaims(
    filter?: {
      campaignId?: string;
      personKey?: string;
      workerId?: string;
      status?: AntiFraudClaimStatus;
    } & PaginationFilter,
  ): Promise<AntiFraudClaim[]> {
    const { limit, offset } = normalizePagination(filter);
    const rows = await this.sql`
      select * from marketing.antifraud_claims
      where (${filter?.campaignId ?? null}::text is null or campaign_id = ${filter?.campaignId ?? null})
        and (${filter?.personKey ?? null}::text is null or person_key = ${filter?.personKey ?? null})
        and (${filter?.workerId ?? null}::text is null or worker_id = ${filter?.workerId ?? null})
        and (${filter?.status ?? null}::text is null or status = ${filter?.status ?? null})
      order by created_at desc
      limit ${limit} offset ${offset}
    `;
    return allRows(rows).map((r) => this.mapAntiFraudClaim(r));
  }

  async updateAntiFraudClaim(
    id: string,
    patch: UpdateAntiFraudClaimInput,
  ): Promise<AntiFraudClaim> {
    return this.sql.begin(async (tx) => {
      const existingRow = firstRow(
        await tx`select * from marketing.antifraud_claims where id = ${id} for update`,
      );
      if (!existingRow) throw new Error(`Anti-fraud claim not found: ${id}`);
      const existing = this.mapAntiFraudClaim(existingRow);
      const rows = await tx`
        update marketing.antifraud_claims set
          cluster_id = ${patch.clusterId !== undefined ? patch.clusterId : existing.clusterId},
          vesting_tier = ${patch.vestingTier ?? existing.vestingTier},
          amount_cents = ${patch.amountCents ?? existing.amountCents},
          status = ${patch.status ?? existing.status},
          reason = ${patch.reason !== undefined ? patch.reason : existing.reason}
        where id = ${id}
        returning *
      `;
      return this.mapAntiFraudClaim(firstRow(rows)!);
    });
  }

  async getAnnualWorkerPaidCents(workerId: string, year: number): Promise<number> {
    const start = new Date(Date.UTC(year, 0, 1));
    const end = new Date(Date.UTC(year + 1, 0, 1));
    const rows = await this.sql`
      select (
        coalesce((
          select sum(amount_cents)::bigint
          from marketing.tasks
          where human_id = ${workerId}
            and status = 'paid'
            and paid_at >= ${start}
            and paid_at < ${end}
        ), 0) +
        coalesce((
          select sum(amount_cents)::bigint
          from marketing.antifraud_claims
          where worker_id = ${workerId}
            and status = 'approved'
            and task_id is null
            and created_at >= ${start}
            and created_at < ${end}
        ), 0)
      )::int as total
    `;
    return asNum(firstRow(rows)?.total);
  }

  async getLifetimePersonBonusCents(personKey: string): Promise<number> {
    const rows = await this.sql`
      select coalesce(sum(amount_cents), 0)::int as total
      from marketing.antifraud_claims
      where person_key = ${personKey}
        and status in ('approved', 'vesting')
    `;
    return asNum(firstRow(rows)?.total);
  }

  async hasMediaHash(mediaHash: string, excludeTaskId?: string): Promise<boolean> {
    const target = mediaHash.trim();
    if (!target) return false;
    const rows = await this.sql`
      select (
        exists(
          select 1 from marketing.antifraud_claims
          where media_hash = ${target}
            and (${excludeTaskId ?? null}::text is null or task_id is distinct from ${excludeTaskId ?? null})
        )
        or exists(
          select 1 from marketing.proofs
          where jsonb_typeof(checkin_media_hashes) = 'array'
            and checkin_media_hashes @> jsonb_build_array(${target}::text)
            and (${excludeTaskId ?? null}::text is null or task_id is distinct from ${excludeTaskId ?? null})
        )
      ) as found
    `;
    return asBool(firstRow(rows)?.found);
  }

  async resetDailyCounters(): Promise<void> {
    const nowIso = isoNow(this.clock);
    const now = new Date(this.clock.now());
    const resetMeta = JSON.stringify({ dailyResetAt: nowIso });
    await this.sql.begin(async (tx) => {
      await tx`
        update marketing.campaigns
        set daily_spent_cents = coalesce((
              select held from marketing.fiat_payout_holds where campaign_id = marketing.campaigns.id
            ), 0),
            metadata = metadata || ${resetMeta}::text::jsonb,
            updated_at = ${now}
      `;
      await tx`
        update marketing.agents
        set turns_used_today = 0,
            cooldown_until = case when status in ('rate_limited', 'cooldown') then null else cooldown_until end,
            status = case when status in ('rate_limited', 'cooldown') then 'idle' else status end,
            updated_at = ${now}
      `;
      await tx`update marketing.channels_and_accounts set posts_today = 0, updated_at = ${now}`;
      await tx`update marketing.humans set daily_sends_today = 0, updated_at = ${now}`;
    });
  }

  async getOverview(campaignId?: string): Promise<MarketingOverview> {
    const cid = campaignId ?? null;
    const dayStart = new Date(utcDayStartIso(this.clock));
    // C-08: Single SQL CTE aggregate query — zero N+1, zero full-table row loads!
    const rows = await this.sql`
      with
      camp_daily as (
        select
          c.id,
          c.status,
          c.billing_armed,
          c.risk_dial,
          c.slop_cash_enabled,
          c.monthly_budget_cents,
          c.daily_cap_cents,
          c.reserved_cents,
          c.spent_cents,
          (greatest(0, coalesce(d.activity, 0)) + coalesce(fiat.held, 0))::int as daily_spent_cents
        from marketing.campaigns c
        left join lateral (
          select sum(bl.delta_cents) as activity
          from marketing.budget_daily_activity bl
          where bl.campaign_id = c.id
            and bl.window_at >= greatest(
              ${dayStart},
              coalesce((c.metadata->>'dailyResetAt')::timestamptz, ${dayStart})
            )
        ) d on true
        left join marketing.fiat_payout_holds fiat on fiat.campaign_id = c.id
        where (${cid}::text is null or c.id = ${cid})
      ),
      camp_agg as (
        select
          count(*)::int as total,
          count(*) filter (where status = 'active')::int as active,
          count(*) filter (where billing_armed)::int as billing_armed_count,
          count(*) filter (where risk_dial = 'lockdown')::int as lockdown_count,
          count(*) filter (where slop_cash_enabled)::int as slop_cash_enabled_count,
          coalesce(sum(monthly_budget_cents), 0)::bigint as monthly_budget_cents,
          coalesce(sum(daily_cap_cents), 0)::bigint as daily_cap_cents,
          coalesce(sum(reserved_cents), 0)::bigint as reserved_cents,
          coalesce(sum(spent_cents), 0)::bigint as spent_cents,
          coalesce(sum(daily_spent_cents), 0)::bigint as daily_spent_cents
        from camp_daily
      ),
      agent_agg as (
        select
          count(*)::int as total,
          count(*) filter (where session_healthy and status <> 'paused_stop')::int as healthy,
          count(*) filter (where status = 'paused_stop')::int as paused,
          count(*) filter (where status in ('rate_limited', 'cooldown'))::int as rate_limited,
          coalesce(sum(turns_used_today), 0)::int as turns_used_today,
          coalesce(sum(daily_turn_cap), 0)::int as daily_turn_cap_total,
          count(*) filter (where provider = 'chatgpt')::int as prov_chatgpt,
          count(*) filter (where provider = 'claude')::int as prov_claude,
          count(*) filter (where provider = 'gemini')::int as prov_gemini,
          count(*) filter (where provider = 'surplus')::int as prov_surplus
        from marketing.agents
      ),
      device_agg as (
        select
          count(*)::int as total,
          count(*) filter (where status in ('online', 'leased'))::int as online,
          count(*) filter (where status = 'leased')::int as leased,
          count(*) filter (where status = 'needs_takeover')::int as needs_takeover,
          coalesce(sum(daily_actions_used)
            filter (where daily_action_utc_day >= ${deviceActionUtcDay(dayStart.getTime())}), 0)::int
            as actions_used_today
        from marketing.devices
      ),
      human_agg as (
        select
          count(*)::int as total,
          count(*) filter (where stopped)::int as stopped,
          count(*) filter (where banned)::int as banned,
          count(*) filter (where age_years between 18 and 120)::int as verified_adults
        from marketing.humans
      ),
      task_agg as (
        select
          count(*)::int as total,
          count(*) filter (where status not in ('paid', 'cancelled'))::int as open,
          count(*) filter (where proof_verified)::int as proof_verified,
          count(*) filter (where status = 'paid')::int as paid,
          count(*) filter (where status = 'disputed')::int as disputed
        from marketing.tasks
        where (${cid}::text is null or campaign_id = ${cid})
      ),
      proof_agg as (
        select
          count(*)::int as total,
          count(*) filter (where p.verifier_verdict = 'pending')::int as pending,
          count(*) filter (where p.verifier_verdict = 'verified')::int as verified,
          count(*) filter (where p.verifier_verdict = 'rejected')::int as rejected
        from marketing.proofs p
        join marketing.tasks t on t.id = p.task_id
        where (${cid}::text is null or t.campaign_id = ${cid})
      ),
      outreach_agg as (
        select
          count(*)::int as total,
          count(*) filter (where status = 'queued')::int as queued,
          count(*) filter (where status in ('sent', 'delivered', 'replied'))::int as sent,
          count(*) filter (where status = 'blocked_stop')::int as blocked_stop,
          count(*) filter (where status = 'blocked_policy')::int as blocked_policy
        from marketing.outreach_messages
        where (${cid}::text is null or campaign_id = ${cid})
      ),
      attr_agg as (
        select
          coalesce(sum(case when event_type = 'qr_scan' then count else 0 end), 0)::int as qr_scans,
          coalesce(sum(case when event_type in ('site_visit', 'link_click') then count else 0 end), 0)::int as site_visits,
          coalesce(sum(case when event_type = 'signup_started' then count else 0 end), 0)::int as signups_started,
          coalesce(sum(case when event_type in ('signup_verified_adult', 'signup_verified_18plus') then count else 0 end), 0)::int as verified_adult_signups,
          coalesce(sum(case when event_type in ('video_view', 'video_view_snapshot') then count else 0 end), 0)::int as video_views
        from marketing.attribution_events
        where (${cid}::text is null or campaign_id = ${cid})
      ),
      hook_agg as (
        select
          count(*)::int as total,
          count(*) filter (where h.hook_state = 'disabled_stub')::int as disabled_stub_count,
          count(*) filter (where h.hook_state = 'settled_onchain')::int as settled_count
        from marketing.slop_cash_hooks h
        join marketing.tasks t on t.id = h.task_id
        where (${cid}::text is null or t.campaign_id = ${cid})
      )
      select
        c.total as c_total, c.active as c_active, c.billing_armed_count as c_billing_armed,
        c.lockdown_count as c_lockdown, c.slop_cash_enabled_count as c_slop_cash,
        c.monthly_budget_cents as b_monthly, c.daily_cap_cents as b_daily_cap,
        c.reserved_cents as b_reserved, c.spent_cents as b_spent, c.daily_spent_cents as b_daily_spent,
        a.total as a_total, a.healthy as a_healthy, a.paused as a_paused, a.rate_limited as a_rate_limited,
        a.turns_used_today as a_turns, a.daily_turn_cap_total as a_turn_cap,
        a.prov_chatgpt, a.prov_claude, a.prov_gemini, a.prov_surplus,
        d.total as d_total, d.online as d_online, d.leased as d_leased,
        d.needs_takeover as d_takeover, d.actions_used_today as d_actions,
        h.total as h_total, h.stopped as h_stopped, h.banned as h_banned, h.verified_adults as h_adults,
        t.total as t_total, t.open as t_open, t.proof_verified as t_verified, t.paid as t_paid, t.disputed as t_disputed,
        p.total as p_total, p.pending as p_pending, p.verified as p_verified, p.rejected as p_rejected,
        o.total as o_total, o.queued as o_queued, o.sent as o_sent,
        o.blocked_stop as o_blocked_stop, o.blocked_policy as o_blocked_policy,
        at.qr_scans, at.site_visits, at.signups_started, at.verified_adult_signups, at.video_views,
        sk.total as sk_total, sk.disabled_stub_count as sk_disabled, sk.settled_count as sk_settled
      from camp_agg c, agent_agg a, device_agg d, human_agg h,
           task_agg t, proof_agg p, outreach_agg o, attr_agg at, hook_agg sk
    `;
    const r = firstRow(rows)!;
    const monthlyBudgetCents = asNum(r.b_monthly);
    const reservedCents = asNum(r.b_reserved);
    const spentCents = asNum(r.b_spent);
    const verifiedAdultSignups = asNum(r.verified_adult_signups);
    const blendedCpaCents =
      verifiedAdultSignups > 0 ? Math.round(spentCents / verifiedAdultSignups) : null;
    const since14d = new Date(this.clock.now() - 14 * 86_400_000);
    const [dailySpendRows, dailySignupRows] = await Promise.all([
      this.sql`
        select
          to_char(created_at at time zone 'UTC', 'YYYY-MM-DD') as day,
          coalesce(sum(case when entry_type = 'refund' then -amount_cents else amount_cents end), 0)::bigint as net_cents
        from marketing.budget_ledger
        where entry_type in ('commit', 'refund')
          and created_at >= ${since14d}
          and (${cid}::text is null or campaign_id = ${cid})
        group by 1
        order by 1 asc
      `,
      this.sql`
        select
          to_char(created_at at time zone 'UTC', 'YYYY-MM-DD') as day,
          coalesce(sum(count), 0)::int as signups
        from marketing.attribution_events
        where event_type in ('signup_verified_adult', 'signup_verified_18plus')
          and created_at >= ${since14d}
          and (${cid}::text is null or campaign_id = ${cid})
        group by 1
        order by 1 asc
      `,
    ]);
    const spendByDay = new Map<string, number>();
    for (const sr of allRows(dailySpendRows)) {
      spendByDay.set(asStr(sr.day), asNum(sr.net_cents));
    }
    const signupsByDay = new Map<string, number>();
    for (const ur of allRows(dailySignupRows)) {
      signupsByDay.set(asStr(ur.day), asNum(ur.signups));
    }
    const nowIsoStr = isoNow(this.clock);
    const nowDayMs = Date.parse(`${nowIsoStr.slice(0, 10)}T00:00:00.000Z`);
    const cpaHistoryCents: number[] = [];
    let cumSpend = 0;
    let cumSignups = 0;
    for (let i = 13; i >= 0; i -= 1) {
      const day = new Date(nowDayMs - i * 86_400_000).toISOString().slice(0, 10);
      cumSpend = Math.max(0, cumSpend + (spendByDay.get(day) ?? 0));
      cumSignups += signupsByDay.get(day) ?? 0;
      if (cumSignups > 0) {
        cpaHistoryCents.push(Math.round(cumSpend / cumSignups));
      } else if (cpaHistoryCents.length > 0) {
        cpaHistoryCents.push(cpaHistoryCents[cpaHistoryCents.length - 1] ?? 0);
      }
    }
    if (cpaHistoryCents.length === 0 && blendedCpaCents !== null) {
      cpaHistoryCents.push(blendedCpaCents);
    }

    return {
      generatedAt: nowIsoStr,
      campaigns: {
        total: asNum(r.c_total),
        active: asNum(r.c_active),
        billingArmedCount: asNum(r.c_billing_armed),
        lockdownCount: asNum(r.c_lockdown),
        slopCashEnabledCount: asNum(r.c_slop_cash),
      },
      budget: {
        monthlyBudgetCents,
        dailyCapCents: asNum(r.b_daily_cap),
        reservedCents,
        spentCents,
        dailySpentCents: asNum(r.b_daily_spent),
        remainingMonthlyCents: Math.max(0, monthlyBudgetCents - reservedCents - spentCents),
      },
      agents: {
        total: asNum(r.a_total),
        healthy: asNum(r.a_healthy),
        paused: asNum(r.a_paused),
        rateLimited: asNum(r.a_rate_limited),
        turnsUsedToday: asNum(r.a_turns),
        dailyTurnCapTotal: asNum(r.a_turn_cap),
        byProvider: {
          chatgpt: asNum(r.prov_chatgpt),
          claude: asNum(r.prov_claude),
          gemini: asNum(r.prov_gemini),
          surplus: asNum(r.prov_surplus),
        },
      },
      devices: {
        total: asNum(r.d_total),
        online: asNum(r.d_online),
        leased: asNum(r.d_leased),
        needsTakeover: asNum(r.d_takeover),
        actionsUsedToday: asNum(r.d_actions),
      },
      humans: {
        total: asNum(r.h_total),
        stopped: asNum(r.h_stopped),
        banned: asNum(r.h_banned),
        verifiedAdults: asNum(r.h_adults),
      },
      tasks: {
        total: asNum(r.t_total),
        open: asNum(r.t_open),
        proofVerified: asNum(r.t_verified),
        paid: asNum(r.t_paid),
        disputed: asNum(r.t_disputed),
      },
      proofs: {
        total: asNum(r.p_total),
        pending: asNum(r.p_pending),
        verified: asNum(r.p_verified),
        rejected: asNum(r.p_rejected),
      },
      outreach: {
        total: asNum(r.o_total),
        queued: asNum(r.o_queued),
        sent: asNum(r.o_sent),
        blockedStop: asNum(r.o_blocked_stop),
        blockedPolicy: asNum(r.o_blocked_policy),
      },
      attribution: {
        qrScans: asNum(r.qr_scans),
        siteVisits: asNum(r.site_visits),
        signupsStarted: asNum(r.signups_started),
        verifiedAdultSignups,
        videoViews: asNum(r.video_views),
        blendedCpaCents,
        cpaHistoryCents,
      },
      slopCashHooks: {
        total: asNum(r.sk_total),
        disabledStubCount: asNum(r.sk_disabled),
        settledCount: asNum(r.sk_settled),
      },
    };
  }

  // ---- Pass-3 Contract 4 (Postgres) ----

  reserveLlmTurn(agentId: string, budget: LlmTurnEstimate): Promise<ReserveLlmTurnResult> {
    return this.sql.begin(async (tx) => {
      await tx`select pg_advisory_xact_lock(hashtextextended('marketing:llm-budget', 0))`;
      const nowDate = new Date(this.clock.now());
      const admittedAt = nowDate.toISOString();
      const day = admittedAt.slice(0, 10);
      const dayStart = new Date(`${day}T00:00:00.000Z`);
      const dayEnd = new Date(dayStart.getTime() + 86_400_000);
      await tx`delete from marketing.llm_budget_reservations where day < ${day}::date`;
      const usage = firstRow(await tx`
        select coalesce(sum(tokens), 0) as tokens, coalesce(sum(cost_micros), 0) as cost_micros
        from (
          select input_tokens::bigint + output_tokens as tokens, cost_micros
          from marketing.llm_trajectories where created_at >= ${dayStart} and created_at < ${dayEnd}
          union all
          select estimated_tokens as tokens, estimated_cost_micros as cost_micros
          from marketing.llm_budget_reservations where day = ${day}::date
        ) usage
      `);
      const decision = evaluateLlmBudget({
        ...budget, tokensUsedToday: asNum(usage?.tokens), costMicrosToday: asNum(usage?.cost_micros),
      });
      if (!decision.allowed) return { kind: "budget_blocked", reason: decision.reason ?? "llm_budget_exceeded" };
      const rows = await tx`select * from marketing.agents where id = ${agentId} for update`;
      const ar = firstRow(rows);
      if (!ar) throw new Error(`Agent not found: ${agentId}`);
      const rawAgent = this.mapAgent(ar);
      const dayRolled = rawAgent.updatedAt.slice(0, 10) < day;
      const candidate: MarketingAgent = dayRolled
        ? {
            ...rawAgent,
            turnsUsedToday: 0,
            status:
              rawAgent.status === "rate_limited" || rawAgent.status === "cooldown"
                ? "idle"
                : rawAgent.status,
            cooldownUntil:
              rawAgent.status === "rate_limited" || rawAgent.status === "cooldown"
                ? null
                : rawAgent.cooldownUntil,
          }
        : rawAgent;

      const turnPolicy = evaluateAgentTurnPolicy({
        agent: candidate,
        nowMs: nowDate.getTime(),
        targetStopped: false,
        lockdown: false,
      });

      if (!turnPolicy.allowed) {
        if (dayRolled) {
          await tx`
            update marketing.agents set
              turns_used_today = 0,
              status = ${candidate.status},
              cooldown_until = ${candidate.cooldownUntil ? new Date(candidate.cooldownUntil) : null},
              updated_at = greatest(updated_at, ${nowDate})
            where id = ${agentId}
          `;
        }
        return { kind: "agent_blocked", agent: candidate, reason: turnPolicy.reason };
      }

      const nextTurns = candidate.turnsUsedToday + 1;
      const updatedRows = await tx`
        update marketing.agents set
          turns_used_today = ${nextTurns},
          status = ${candidate.status},
          cooldown_until = ${candidate.cooldownUntil ? new Date(candidate.cooldownUntil) : null},
          updated_at = greatest(updated_at, ${nowDate})
        where id = ${agentId}
          and (${dayRolled} or turns_used_today < daily_turn_cap)
        returning *
      `;
      const updatedRow = firstRow(updatedRows);
      if (!updatedRow) {
        return { kind: "agent_blocked", agent: candidate, reason: "daily_turn_cap_reached" };
      }
      const id = this.idGen();
      await tx`
        insert into marketing.llm_budget_reservations (id, day, estimated_tokens, estimated_cost_micros)
        values (${id}, ${day}::date, ${budget.estimatedTokens}, ${budget.estimatedCostMicros})
      `;
      return { kind: "reserved", agent: this.mapAgent(updatedRow), reservation: { id, admittedAt } };
    });
  }

  async recordLlmTrajectory(input: RecordLlmTrajectoryInput, reservation?: LlmBudgetReservation): Promise<LlmTrajectoryRecord> {
    const id = reservation?.id ?? input.id ?? this.idGen();
    const createdAt = reservation ? new Date(reservation.admittedAt) : new Date(this.clock.now());
    const normalized = normalizeTrajectoryStatus(input.status);
    const cached = Boolean(input.cached || normalized.cached);
    const leakBlocked = Boolean(input.leakBlocked || normalized.status === "leak_blocked");
    const rows = await this.sql`
      with settled as (
        delete from marketing.llm_budget_reservations where id = ${reservation?.id ?? null}
      )
      insert into marketing.llm_trajectories (
        id, agent_id, campaign_id, provider, model, prompt_hash,
        input_tokens, output_tokens, cached, cost_micros, latency_ms,
        status, failover_chain, leak_blocked, created_at
      ) values (
        ${id}, ${input.agentId ?? null}, ${input.campaignId ?? null},
        ${input.provider}, ${input.model}, ${input.promptHash},
        ${Math.max(0, Math.round(input.inputTokens))},
        ${Math.max(0, Math.round(input.outputTokens))},
        ${cached},
        ${Math.max(0, Math.round(input.costMicros))},
        ${Math.max(0, Math.round(input.latencyMs ?? 0))},
        ${normalized.status}, ${input.failoverChain ?? null}, ${leakBlocked}, ${createdAt}
      ) returning *
    `;
    return this.mapLlmTrajectory(firstRow(rows)!);
  }

  async listLlmTrajectories(filter?: {
    agentId?: string;
    campaignId?: string;
    limit?: number;
    offset?: number;
  }): Promise<LlmTrajectoryRecord[]> {
    const { limit, offset } = normalizePagination(filter);
    const rows = await this.sql`
      select * from marketing.llm_trajectories
      where (${filter?.agentId ?? null}::text is null or agent_id = ${filter?.agentId ?? null})
        and (${filter?.campaignId ?? null}::text is null or campaign_id = ${filter?.campaignId ?? null})
      order by created_at desc
      limit ${limit} offset ${offset}
    `;
    return allRows(rows).map((r) => this.mapLlmTrajectory(r));
  }

  async getDailyLlmUsage(filter?: {
    agentId?: string;
    campaignId?: string;
    dayIso?: string;
  }): Promise<DailyLlmUsage> {
    const day = (filter?.dayIso ?? isoNow(this.clock)).slice(0, 10);
    const dayStart = new Date(`${day}T00:00:00.000Z`);
    const dayEnd = new Date(dayStart.getTime() + 86_400_000);
    const rows = await this.sql`
      select
        count(*)::int as calls,
        count(*) filter (where cached)::int as cached_calls,
        coalesce(sum(input_tokens), 0)::int as input_tokens,
        coalesce(sum(output_tokens), 0)::int as output_tokens,
        coalesce(sum(cost_micros), 0)::bigint as cost_micros,
        count(*) filter (where leak_blocked or status = 'leak_blocked')::int as leak_blocked_calls,
        count(*) filter (where status = 'budget_blocked')::int as budget_blocked_calls
      from marketing.llm_trajectories
      where created_at >= ${dayStart}
        and created_at < ${dayEnd}
        and (${filter?.agentId ?? null}::text is null or agent_id = ${filter?.agentId ?? null})
        and (${filter?.campaignId ?? null}::text is null or campaign_id = ${filter?.campaignId ?? null})
    `;
    const r = firstRow(rows);
    const inputTokens = asNum(r?.input_tokens);
    const outputTokens = asNum(r?.output_tokens);
    return {
      day,
      calls: asNum(r?.calls),
      cachedCalls: asNum(r?.cached_calls),
      inputTokens,
      outputTokens,
      totalTokens: inputTokens + outputTokens,
      costMicros: asNum(r?.cost_micros),
      leakBlockedCalls: asNum(r?.leak_blocked_calls),
      budgetBlockedCalls: asNum(r?.budget_blocked_calls),
    };
  }

  async isContactSuppressed(contactHash: string): Promise<ContactSuppressionRecord | null> {
    const rows = await this.sql`
      select * from marketing.contact_suppression
      where contact_hash = ${contactHash}
      limit 1
    `;
    const r = firstRow(rows);
    return r ? this.mapContactSuppression(r) : null;
  }

  async listContactSuppressions(
    limit = DEFAULT_LIST_LIMIT,
    offset = 0,
  ): Promise<ContactSuppressionRecord[]> {
    const { limit: safeLimit, offset: safeOffset } = normalizePagination({ limit, offset });
    const rows = await this.sql`
      select * from marketing.contact_suppression
      order by suppressed_at desc
      limit ${safeLimit} offset ${safeOffset}
    `;
    return allRows(rows).map((r) => this.mapContactSuppression(r));
  }

  async recordContactSuppression(input: RecordContactSuppressionInput, db = this.sql): Promise<ContactSuppressionRecord> {
    const now = new Date(this.clock.now());
    const rows = await db`
      insert into marketing.contact_suppression (
        contact_hash, reason, source_channel, is_minor, suppressed_at, worker_phone_hash
      ) values (
        ${input.contactHash}, ${input.reason}, ${input.sourceChannel},
        ${Boolean(input.isMinor)}, ${now}, ${minorSuppressionPhoneHash(input, this.hashKey)}
      )
      on conflict (contact_hash) do update set
        reason = excluded.reason,
        source_channel = excluded.source_channel,
        is_minor = (marketing.contact_suppression.is_minor or excluded.is_minor),
        worker_phone_hash = coalesce(marketing.contact_suppression.worker_phone_hash, excluded.worker_phone_hash)
      returning *
    `;
    await db`
      delete from marketing.enrichment_cache
      where contact_hash = ${input.contactHash}
    `;
    return this.mapContactSuppression(firstRow(rows)!);
  }

  async deleteContactSuppression(
    contactHash: string,
  ): Promise<{ deleted: boolean; refusedMinor?: boolean }> {
    const trimmed = contactHash.trim();
    if (!trimmed) return { deleted: false };
    return this.sql.begin(async (tx) => {
      const existing = firstRow(await tx`
        select is_minor from marketing.contact_suppression
        where contact_hash = ${trimmed}
        for update
      `);
      if (!existing) return { deleted: false };
      if (asBool(existing.is_minor)) {
        return { deleted: false, refusedMinor: true };
      }
      await tx`
        delete from marketing.contact_suppression
        where contact_hash = ${trimmed}
      `;
      return { deleted: true };
    });
  }

  async getContactTouchpointStats(
    contactHash: string,
    nowMs: number,
  ): Promise<ContactTouchpointStats> {
    const rows = await this.sql`
      select is_cold, replied, touched_at
      from marketing.contact_touchpoints
      where contact_hash = ${contactHash}
      order by touched_at desc
    `;
    const list = allRows(rows);
    const cutoff30d = nowMs - 30 * 86_400_000;
    const dayStartMs = Date.parse(new Date(nowMs).toISOString().slice(0, 10) + "T00:00:00.000Z");

    let lastColdMs: number | null = null;
    let coldTouches30d = 0;
    let unansweredColdStreak = 0;
    let streakBroken = false;
    let opTouchesToday = 0;

    for (const row of list) {
      const iso = toIso(row.touched_at);
      const ts = Date.parse(iso);
      if (!Number.isFinite(ts)) continue;
      const isCold = asBool(row.is_cold);
      if (asBool(row.replied)) streakBroken = true;
      if (isCold) {
        if (lastColdMs === null) lastColdMs = ts;
        if (ts >= cutoff30d && ts <= nowMs) coldTouches30d += 1;
        if (!streakBroken) unansweredColdStreak += 1;
      } else if (ts >= dayStartMs && ts <= nowMs) {
        opTouchesToday += 1;
      }
    }

    const daysSinceLastCold =
      lastColdMs === null ? 999 : Math.max(0, Math.floor((nowMs - lastColdMs) / 86_400_000));

    return {
      contactHash,
      daysSinceLastCold,
      coldTouches30d,
      unansweredColdStreak,
      opTouchesToday,
      lastTouchedAt: list[0] ? toIso(list[0].touched_at) : null,
    };
  }

  async recordContactTouchpoint(input: {
    contactHash: string;
    campaignId?: string | null;
    surface: ContactTouchSurface;
    isCold: boolean;
    answered?: boolean;
  }): Promise<void> {
    const id = this.idGen();
    const now = new Date(this.clock.now());
    await this.sql`
      insert into marketing.contact_touchpoints (
        id, contact_hash, campaign_id, surface, is_cold, replied, touched_at
      ) values (
        ${id}, ${input.contactHash}, ${input.campaignId ?? null},
        ${input.surface}, ${input.isCold}, ${Boolean(input.answered)}, ${now}
      )
    `;
  }

  async getCampaignStopStats(campaignId: string): Promise<CampaignStopStats> {
    const rows = await this.sql`
      with campaign_contacts as (
        select
          m.human_id,
          bool_or(m.direction = 'outbound' and (m.sent_at is not null or m.status = any(${[...OUTREACH_CONTACT_STATES]}::text[]))) as contacted,
          bool_or(h.stopped or m.status = 'blocked_stop') as stopped
        from marketing.outreach_messages m
        left join marketing.humans h on h.id = m.human_id
        where m.campaign_id = ${campaignId}
          and m.human_id is not null
          and ${reportableOutreach(this.sql)}
        group by m.human_id
      )
      select
        count(*) filter (where contacted)::int as contacted_humans,
        count(*) filter (where contacted and stopped)::int as stopped_humans
      from campaign_contacts
    `;
    const r = firstRow(rows);
    const contactedHumans = asNum(r?.contacted_humans);
    const stoppedHumans = asNum(r?.stopped_humans);
    const stopRateBps =
      contactedHumans > 0 ? Math.round((stoppedHumans * 10_000) / contactedHumans) : 0;
    return { contactedHumans, stoppedHumans, stopRateBps };
  }

  async quarantineClaimsBatch(
    ids: readonly string[],
    clusterId: string,
    reason: string,
  ): Promise<number> {
    if (ids.length === 0) return 0;
    const rows = await this.sql`
      update marketing.antifraud_claims set
        cluster_id = ${clusterId},
        status = 'quarantined',
        reason = ${reason}
      where id = any(${[...ids]})
      returning id
    `;
    return allRows(rows).length;
  }

  async updateBanditArmsBatch(updates: readonly BanditArmBatchUpdate[]): Promise<BanditArm[]> {
    if (updates.length === 0) return [];
    const now = new Date(this.clock.now());
    const ids = updates.map((u) => u.id);
    const alphas = updates.map((u) => u.alpha);
    const betas = updates.map((u) => u.beta);
    const weights = updates.map((u) => u.weight);
    const statuses = updates.map((u) => u.status);
    const rows = await this.sql`
      update marketing.bandit_arms as target set
        alpha = v.alpha,
        beta = v.beta,
        weight = v.weight,
        status = v.status,
        updated_at = ${now}
      from unnest(
        ${ids}::text[],
        ${alphas}::double precision[],
        ${betas}::double precision[],
        ${weights}::double precision[],
        ${statuses}::text[]
      ) as v(id, alpha, beta, weight, status)
      where target.id = v.id
      returning target.*
    `;
    const byId = new Map(allRows(rows).map((row) => [asStr(row.id), this.mapBanditArm(row)]));
    const ordered: BanditArm[] = [];
    for (const u of updates) {
      const arm = byId.get(u.id);
      if (arm) ordered.push(arm);
    }
    return ordered;
  }

  async upsertCityPack(
    code: string,
    stage: CityLaunchStage,
    config: Record<string, unknown>,
  ): Promise<CityPackOverride> {
    const normalized = code.trim().toLowerCase();
    const canonicalStage = normalizeCityLaunchStage(stage);
    const now = new Date(this.clock.now());
    const payload = JSON.stringify(config);
    const rows = await this.sql`
      insert into marketing.city_packs (code, stage, config, updated_at)
      values (${normalized}, ${canonicalStage}, ${payload}::text::jsonb, ${now})
      on conflict (code) do update set
        stage = excluded.stage,
        config = excluded.config,
        updated_at = excluded.updated_at
      returning *
    `;
    return this.mapCityPackOverride(firstRow(rows)!);
  }

  async listCityPacksOverrides(): Promise<CityPackOverride[]> {
    const rows = await this.sql`
      select * from marketing.city_packs
      order by code asc
    `;
    return allRows(rows).map((r) => this.mapCityPackOverride(r));
  }

  private mapDiscoveredLead(r: Row): PersistedDiscoveredLead {
    return {
      id: asStr(r.id),
      city: asStr(r.city, "nyc"),
      dedupeKey: asStr(r.dedupe_key),
      source: asStr(r.source),
      category: asStr(r.category),
      title: asStr(r.title),
      url: asOptStr(r.url),
      desireLane: asOptStr(r.desire_lane),
      vertical: asStr(r.vertical, "ntwrk") as BrandAppId,
      payload: toJsonObj(r.payload),
      firstSeenAt: toIso(r.first_seen_at),
      lastSeenAt: toIso(r.last_seen_at),
      convertedEntityId: asOptStr(r.converted_entity_id),
    };
  }

  async upsertDiscoveredLead(input: UpsertDiscoveredLeadInput): Promise<PersistedDiscoveredLead> {
    const id = input.id ?? this.idGen();
    const city = input.city.trim().toLowerCase() || "nyc";
    const dedupeKey = input.dedupeKey.trim();
    const now = new Date(this.clock.now());
    const payloadJson = JSON.stringify(input.payload ?? {});
    const hasUrl = input.url !== undefined;
    const hasDesireLane = input.desireLane !== undefined;
    const hasConverted = input.convertedEntityId !== undefined;
    const rows = await this.sql`
      insert into marketing.discovered_leads (
        id, city, dedupe_key, source, category, title, url, desire_lane, vertical,
        payload, first_seen_at, last_seen_at, converted_entity_id
      ) values (
        ${id}, ${city}, ${dedupeKey}, ${input.source}, ${input.category}, ${input.title},
        ${input.url ?? null}, ${input.desireLane ?? null}, ${input.vertical ?? "ntwrk"},
        ${payloadJson}::text::jsonb, ${now}, ${now}, ${input.convertedEntityId ?? null}
      )
      on conflict (city, dedupe_key) do update set
        source = excluded.source,
        category = excluded.category,
        title = excluded.title,
        url = case when ${hasUrl} then excluded.url else marketing.discovered_leads.url end,
        desire_lane = case when ${hasDesireLane} then excluded.desire_lane else marketing.discovered_leads.desire_lane end,
        vertical = excluded.vertical,
        payload = marketing.discovered_leads.payload || excluded.payload,
        last_seen_at = excluded.last_seen_at,
        converted_entity_id = case when ${hasConverted} then excluded.converted_entity_id else marketing.discovered_leads.converted_entity_id end
      returning *
    `;
    return this.mapDiscoveredLead(firstRow(rows)!);
  }

  async listDiscoveredLeads(
    filter?: {
      city?: string;
      category?: string;
      desireLane?: string;
      vertical?: BrandAppId;
      unconvertedOnly?: boolean;
    } & PaginationFilter,
  ): Promise<PersistedDiscoveredLead[]> {
    const { limit, offset } = normalizePagination(filter);
    const cityNorm = filter?.city?.trim().toLowerCase() || null;
    const unconvertedOnly = Boolean(filter?.unconvertedOnly);
    const rows = await this.sql`
      select * from marketing.discovered_leads
      where (${cityNorm}::text is null or city = ${cityNorm})
        and (${filter?.category ?? null}::text is null or category = ${filter?.category ?? null})
        and (${filter?.desireLane ?? null}::text is null or desire_lane = ${filter?.desireLane ?? null})
        and (${filter?.vertical ?? null}::text is null or vertical = ${filter?.vertical ?? null})
        and (not ${unconvertedOnly} or converted_entity_id is null)
      order by last_seen_at desc
      limit ${limit} offset ${offset}
    `;
    return allRows(rows).map((r) => this.mapDiscoveredLead(r));
  }

  private mapDesireLaneOverride(r: Row): DesireLaneOverrideRecord {
    return {
      id: asStr(r.id),
      spec: toJsonObj(r.spec),
      enabled: asBool(r.enabled),
      updatedAt: toIso(r.updated_at),
    };
  }

  async upsertDesireLaneOverride(
    id: string,
    spec: Record<string, unknown>,
    enabled = true,
  ): Promise<DesireLaneOverrideRecord> {
    const key = id.trim();
    const now = new Date(this.clock.now());
    const payload = JSON.stringify(spec);
    const rows = await this.sql`
      insert into marketing.desire_lanes (id, spec, enabled, updated_at)
      values (${key}, ${payload}::text::jsonb, ${Boolean(enabled)}, ${now})
      on conflict (id) do update set
        spec = excluded.spec,
        enabled = excluded.enabled,
        updated_at = excluded.updated_at
      returning *
    `;
    return this.mapDesireLaneOverride(firstRow(rows)!);
  }

  async listDesireLaneOverrides(filter?: { enabledOnly?: boolean }): Promise<DesireLaneOverrideRecord[]> {
    const enabledOnly = Boolean(filter?.enabledOnly);
    const rows = await this.sql`
      select * from marketing.desire_lanes
      where (not ${enabledOnly} or enabled = true)
      order by id asc
    `;
    return allRows(rows).map((r) => this.mapDesireLaneOverride(r));
  }

  async cancelPendingOutreachForContact(opts: {
    humanIds?: readonly string[];
    contactHash?: string | null;
    contactHashes?: readonly string[];
    contactEmail?: string | null;
    reason?: string;
    markStopped?: boolean;
  }, db = this.sql): Promise<number> {
    const ids = new Set<string>(opts.humanIds ?? []);
    const hashes = new Set<string>();
    if (opts.contactHash) hashes.add(opts.contactHash);
    for (const h of opts.contactHashes ?? []) {
      if (h) hashes.add(h);
    }
    const normEmail = opts.contactEmail?.trim().toLowerCase() || null;
    if (hashes.size > 0 || normEmail) {
      const hashList = [...hashes];
      const hr = await db`
        select id from marketing.humans
        where (cardinality(${hashList}::text[]) > 0 and (contact_key = any(${hashList}) or phone_hash = any(${hashList}) or platform_phone_hash = any(${hashList})))
           or (${normEmail}::text is not null and lower(btrim(contact_email)) = ${normEmail})
      `;
      for (const row of allRows(hr)) {
        const id = asStr(row.id);
        if (id) ids.add(id);
      }
    }
    if (opts.markStopped !== false && ids.size > 0) {
      await db`
        update marketing.humans
        set stopped = true, updated_at = ${new Date(this.clock.now())}
        where id = any(${[...ids]}::text[]) and stopped = false
      `;
    }
    if (ids.size === 0 && !normEmail) return 0;
    const rows = await db`
      update marketing.outreach_messages
      set status = 'blocked_stop', gmail_opening_at = null
      where status = any(${["queued", "drafted", "dry_run", ...GMAIL_DRAFT_STATUSES]}::text[])
        and (human_id = any(${[...ids]}::text[]) or lower(btrim(gmail_recipient)) = ${normEmail})
      returning id
    `;
    return allRows(rows).length;
  }

  async resolveCrossChannelContact(opts: {
    humanIds?: readonly string[];
    contactHashes?: readonly string[];
    contactEmail?: string | null;
    handleHint?: string | null;
  }): Promise<{
    humanIds: string[];
    contactHashes: string[];
    emails: string[];
    platformPhoneHashes: string[];
    vipIds: string[];
    bdDealIds: string[];
  }> {
    const humanIds = new Set<string>(opts.humanIds ?? []);
    const contactHashes = new Set<string>((opts.contactHashes ?? []).filter(Boolean));
    const emails = new Set<string>();
    const platformPhoneHashes = new Set<string>();
    const vipIds = new Set<string>();
    const bdDealIds = new Set<string>();
    const normEmail = opts.contactEmail?.trim().toLowerCase() || null;
    const normHint = opts.handleHint?.trim().toLowerCase().replace(/^@+/, "") || null;
    if (normEmail) emails.add(normEmail);

    const expandHumansPg = async (): Promise<void> => {
      const idList = [...humanIds];
      const hashList = [...contactHashes];
      const emailList = [...emails];
      if (idList.length === 0 && hashList.length === 0 && emailList.length === 0) return;
      const hr = await this.sql`
        select id, contact_key, phone_hash, platform_phone_hash, contact_email
        from marketing.humans
        where (cardinality(${idList}::text[]) > 0 and id = any(${idList}))
           or (cardinality(${hashList}::text[]) > 0 and (contact_key = any(${hashList}) or phone_hash = any(${hashList}) or platform_phone_hash = any(${hashList})))
           or (cardinality(${emailList}::text[]) > 0 and lower(btrim(contact_email)) = any(${emailList}))
      `;
      for (const row of allRows(hr)) {
        const id = asStr(row.id);
        const ck = asStr(row.contact_key);
        const ph = asOptStr(row.phone_hash);
        const pph = asOptStr(row.platform_phone_hash);
        const em = asOptStr(row.contact_email)?.trim().toLowerCase() || null;
        if (id) humanIds.add(id);
        if (ck) contactHashes.add(ck);
        if (ph) contactHashes.add(ph);
        if (pph) {
          contactHashes.add(pph);
          platformPhoneHashes.add(pph);
        }
        if (em) emails.add(em);
      }
    };

    await expandHumansPg();

    const emailList1 = [...emails];
    const hintPattern = normHint && normHint.length >= 3 ? `%${normHint}%` : null;
    if (emailList1.length > 0 || hintPattern) {
      const vr = await this.sql`
        select id, contact_email
        from marketing.vip_prospects
        where (cardinality(${emailList1}::text[]) > 0 and lower(btrim(contact_email)) = any(${emailList1}))
           or (${hintPattern}::text is not null and lower(public_source) like ${hintPattern})
      `;
      for (const row of allRows(vr)) {
        const id = asStr(row.id);
        const em = asOptStr(row.contact_email)?.trim().toLowerCase() || null;
        if (id) vipIds.add(id);
        if (em) emails.add(em);
      }
    }

    await expandHumansPg();

    const emailList2 = [...emails];
    if (emailList2.length > 0) {
      const dr = await this.sql`
        select id from marketing.bd_deals
        where lower(btrim(contact_email)) = any(${emailList2})
      `;
      for (const row of allRows(dr)) {
        const id = asStr(row.id);
        if (id) bdDealIds.add(id);
      }
    }

    return {
      humanIds: [...humanIds],
      contactHashes: [...contactHashes],
      emails: [...emails],
      platformPhoneHashes: [...platformPhoneHashes],
      vipIds: [...vipIds],
      bdDealIds: [...bdDealIds],
    };
  }

  private parseJsonRecord(v: unknown): Record<string, unknown> {
    if (v && typeof v === "object" && !Array.isArray(v)) {
      return v as Record<string, unknown>;
    }
    if (typeof v === "string") {
      try {
        const parsed: unknown = JSON.parse(v);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          return parsed as Record<string, unknown>;
        }
      } catch {
        return {};
      }
    }
    return {};
  }

  private mapEnrichmentCache(r: Row): EnrichmentCacheEntry {
    return {
      cacheKey: asStr(r.cache_key),
      provider: asStr(r.provider, "apollo"),
      operation: asStr(r.operation, "people_match") as EnrichmentCacheEntry["operation"],
      contactHash: asOptStr(r.contact_hash),
      payload: this.parseJsonRecord(r.payload),
      verifiedEmail: asBool(r.verified_email),
      creditsSpent: asNum(r.credits_spent),
      fetchedAt: toIso(r.fetched_at),
      expiresAt: toIso(r.expires_at),
    };
  }

  private mapApolloCredit(r: Row): ApolloCreditLedgerEntry {
    return {
      id: asStr(r.id),
      campaignId: asOptStr(r.campaign_id),
      operation: asStr(r.operation, "people_match") as ApolloOperationKind,
      credits: asNum(r.credits),
      costCents: asNum(r.cost_cents),
      cacheHit: asBool(r.cache_hit),
      dryRun: asBool(r.dry_run),
      idempotencyKey: asStr(r.idempotency_key),
      createdAt: toIso(r.created_at),
    };
  }

  private mapPlatformInteraction(r: Row): PlatformInteractionRecord {
    return {
      id: asStr(r.id),
      campaignId: asOptStr(r.campaign_id),
      platform: asStr(r.platform, "email") as PlatformInteractionRecord["platform"],
      channelAccountId: asOptStr(r.channel_account_id),
      contactHash: asStr(r.contact_hash),
      direction: (asStr(r.direction, "outbound") === "inbound" ? "inbound" : "outbound"),
      interactionKind: asStr(r.interaction_kind),
      reportRiskScore: asNum(r.report_risk_score),
      outcome: asStr(r.outcome, "sent") as PlatformInteractionOutcome,
      createdAt: toIso(r.created_at),
    };
  }

  private mapIntakeCandidate(r: Row): IntakeCandidateRecord {
    const rawBreakdown = this.parseJsonRecord(r.score_breakdown);
    const scoreBreakdown: IntakeScoreBreakdown = {
      specificityEffort: asNum(rawBreakdown["specificityEffort"]),
      proofOfWorkAnchoring: asNum(rawBreakdown["proofOfWorkAnchoring"]),
      reliabilityFollowThrough: asNum(rawBreakdown["reliabilityFollowThrough"]),
      bilateralValueFit: asNum(rawBreakdown["bilateralValueFit"]),
      disqualifiers: Array.isArray(rawBreakdown["disqualifiers"])
        ? rawBreakdown["disqualifiers"].filter((x: unknown): x is string => typeof x === "string")
        : [],
    };
    return {
      id: asStr(r.id),
      campaignId: asOptStr(r.campaign_id),
      city: asStr(r.city, "nyc"),
      targetAppId: asStr(r.target_app_id, "ntwrk") as BrandAppId,
      desireLane: asOptStr(r.desire_lane),
      sourcePlatform: asStr(r.source_platform),
      contactHash: asStr(r.contact_hash),
      statedAge: r.stated_age === null || r.stated_age === undefined ? null : asNum(r.stated_age),
      qualityScore: asNum(r.quality_score),
      scoreBreakdown,
      valueDelivered: asBool(r.value_delivered),
      explicitPositiveSignal: asBool(r.explicit_positive_signal),
      inviteAttempts: asNum(r.invite_attempts),
      status: asStr(r.status, "spotted") as IntakeCandidateStatus,
      createdAt: toIso(r.created_at),
      updatedAt: toIso(r.updated_at),
    };
  }

  async getEnrichmentCache(cacheKey: string, nowMs: number, db = this.sql): Promise<EnrichmentCacheEntry | null> {
    const now = new Date(nowMs);
    const rows = await db`
      select * from marketing.enrichment_cache
      where cache_key = ${cacheKey}
        and expires_at > ${now}
      limit 1
    `;
    const r = firstRow(rows);
    return r ? this.mapEnrichmentCache(r) : null;
  }

  async upsertEnrichmentCache(entry: EnrichmentCacheEntry, db = this.sql): Promise<EnrichmentCacheEntry> {
    const payload = JSON.stringify(entry.payload);
    const rows = await db`
      insert into marketing.enrichment_cache (
        cache_key, provider, operation, contact_hash, payload,
        verified_email, credits_spent, fetched_at, expires_at
      ) values (
        ${entry.cacheKey}, ${entry.provider}, ${entry.operation}, ${entry.contactHash},
        ${payload}::text::jsonb, ${entry.verifiedEmail}, ${entry.creditsSpent},
        ${new Date(entry.fetchedAt)}, ${new Date(entry.expiresAt)}
      )
      on conflict (cache_key) do update set
        provider = excluded.provider,
        operation = excluded.operation,
        contact_hash = coalesce(excluded.contact_hash, marketing.enrichment_cache.contact_hash),
        payload = excluded.payload,
        verified_email = excluded.verified_email,
        credits_spent = excluded.credits_spent,
        fetched_at = excluded.fetched_at,
        expires_at = excluded.expires_at
      returning *
    `;
    return this.mapEnrichmentCache(firstRow(rows)!);
  }

  async purgeEnrichmentCacheByContactHash(contactHash: string): Promise<number> {
    const rows = await this.sql`
      delete from marketing.enrichment_cache
      where contact_hash = ${contactHash}
      returning cache_key
    `;
    return allRows(rows).length;
  }

  async incrementQrBatchStats(
    batchCode: string,
    delta: { scans?: number; verifiedSignups?: number },
  ): Promise<QrBatch | null> {
    const rows = await this.sql`
      update marketing.qr_batches set
        scans = greatest(0, scans + ${delta.scans ?? 0}),
        verified_signups = greatest(0, verified_signups + ${delta.verifiedSignups ?? 0})
      where lower(batch_code) = lower(${batchCode.trim()})
      returning *
    `;
    const r = firstRow(rows);
    return r ? this.mapQrBatch(r) : null;
  }

  async recordOperatorAudit(input: RecordOperatorAuditInput): Promise<OperatorAuditEntry> {
    const id = input.id ?? this.idGen();
    const now = new Date(this.clock.now());
    const detailJson = JSON.stringify(input.detail ?? {});
    const targetType = input.targetType?.trim() || "system";
    const targetId = input.targetId?.trim() ?? "";
    const rows = await this.sql`
      insert into marketing.operator_audit (
        id, actor, action, target_type, target_id, detail, created_at
      ) values (
        ${id}, ${input.actor.trim() || "operator"}, ${input.action.trim()},
        ${targetType}, ${targetId},
        ${detailJson}::text::jsonb, ${now}
      ) returning *
    `;
    return this.mapOperatorAudit(firstRow(rows)!);
  }

  async listOperatorAudit(limit = 50): Promise<OperatorAuditEntry[]> {
    const safeLimit = Math.max(1, Math.min(MAX_LIST_LIMIT, Math.round(limit)));
    const rows = await this.sql`
      select * from marketing.operator_audit
      order by created_at desc
      limit ${safeLimit}
    `;
    return allRows(rows).map((r) => this.mapOperatorAudit(r));
  }

  async getDesireLaneAggregates(campaignId?: string): Promise<DesireLaneAggregate[]> {
    const cid = campaignId ?? null;
    const rows = await this.sql`
      with
      c_agg as (
        select desire_lane as lane, count(*)::int as campaigns, coalesce(sum(spent_cents), 0)::bigint as spend_cents
        from marketing.campaigns
        where desire_lane is not null and (${cid}::text is null or id = ${cid})
        group by desire_lane
      ),
      t_agg as (
        select desire_lane as lane, count(*)::int as tasks
        from marketing.tasks
        where desire_lane is not null and (${cid}::text is null or campaign_id = ${cid})
        group by desire_lane
      ),
      a_agg as (
        select
          desire_lane as lane,
          count(*)::int as arms,
          coalesce(sum(signups), 0)::int as arm_signups,
          coalesce(sum(verified_outcomes), 0)::int as arm_outcomes
        from marketing.bandit_arms
        where desire_lane is not null and (${cid}::text is null or campaign_id = ${cid})
        group by desire_lane
      ),
      d_agg as (
        select desire_lane as lane, count(*)::int as deals
        from marketing.bd_deals
        where desire_lane is not null and (${cid}::text is null or campaign_id = ${cid})
        group by desire_lane
      ),
      v_agg as (
        select desire_lane as lane, count(*)::int as vips
        from marketing.vip_prospects
        where desire_lane is not null and (${cid}::text is null or campaign_id = ${cid})
        group by desire_lane
      ),
      va_agg as (
        select desire_lane as lane, count(*)::int as videos
        from marketing.video_assets
        where desire_lane is not null and (${cid}::text is null or campaign_id = ${cid})
        group by desire_lane
      ),
      ev_agg as (
        select
          desire_lane as lane,
          coalesce(sum(case when arm_id is not null and event_type in ('signup_verified_adult', 'signup_verified_18plus') then count else 0 end), 0)::int as attr_arm_signups,
          coalesce(sum(case when arm_id is not null and is_adult_verified then count else 0 end), 0)::int as attr_arm_outcomes,
          coalesce(sum(case when arm_id is null and event_type in ('signup_verified_adult', 'signup_verified_18plus') then count else 0 end), 0)::int as attr_signups,
          coalesce(sum(case when arm_id is null and is_adult_verified then count else 0 end), 0)::int as attr_outcomes,
          bool_or(is_adult_verified) as has_verified
        from marketing.attribution_events
        where desire_lane is not null and (${cid}::text is null or campaign_id = ${cid})
        group by desire_lane
      ),
      lanes as (
        select lane from c_agg
        union select lane from t_agg
        union select lane from a_agg
        union select lane from d_agg
        union select lane from v_agg
        union select lane from va_agg
        union select lane from ev_agg where has_verified
      )
      select
        l.lane,
        coalesce(c.campaigns, 0)::int as campaigns,
        coalesce(c.spend_cents, 0)::bigint as spend_cents,
        coalesce(t.tasks, 0)::int as tasks,
        coalesce(a.arms, 0)::int as arms,
        coalesce(a.arm_signups, 0)::int as arm_signups,
        coalesce(a.arm_outcomes, 0)::int as arm_outcomes,
        coalesce(d.deals, 0)::int as deals,
        coalesce(v.vips, 0)::int as vips,
        coalesce(va.videos, 0)::int as videos,
        coalesce(ev.attr_arm_signups, 0)::int as attr_arm_signups,
        coalesce(ev.attr_arm_outcomes, 0)::int as attr_arm_outcomes,
        coalesce(ev.attr_signups, 0)::int as attr_signups,
        coalesce(ev.attr_outcomes, 0)::int as attr_outcomes
      from lanes l
      left join c_agg c on c.lane = l.lane
      left join t_agg t on t.lane = l.lane
      left join a_agg a on a.lane = l.lane
      left join d_agg d on d.lane = l.lane
      left join v_agg v on v.lane = l.lane
      left join va_agg va on va.lane = l.lane
      left join ev_agg ev on ev.lane = l.lane
      order by l.lane asc
    `;
    return allRows(rows).map((r) => ({
      lane: asStr(r.lane),
      campaigns: asNum(r.campaigns),
      tasks: asNum(r.tasks),
      arms: asNum(r.arms),
      deals: asNum(r.deals),
      vips: asNum(r.vips),
      videos: asNum(r.videos),
      spendCents: asNum(r.spend_cents),
      signups: Math.max(asNum(r.arm_signups), asNum(r.attr_arm_signups)) + asNum(r.attr_signups),
      verifiedOutcomes:
        Math.max(asNum(r.arm_outcomes), asNum(r.attr_arm_outcomes)) + asNum(r.attr_outcomes),
    }));
  }

  async getCityReadinessAggregates(): Promise<CityReadinessAggregate[]> {
    const rows = await this.sql`
      with
      c_agg as (
        select
          lower(city) as city,
          count(*)::int as campaigns,
          count(*) filter (where status = 'active')::int as active_campaigns,
          coalesce(sum(spent_cents), 0)::bigint as spent_cents,
          coalesce(sum(monthly_budget_cents), 0)::bigint as monthly_budget_cents
        from marketing.campaigns
        group by lower(city)
      ),
      t_agg as (
        select lower(city) as city, count(*)::int as tasks
        from marketing.tasks
        group by lower(city)
      ),
      d_agg as (
        select
          lower(city) as city,
          count(*)::int as deals_total,
          count(*) filter (where stage in ('live', 'audited', 'kit_shipped'))::int as deals_live
        from marketing.bd_deals
        group by lower(city)
      ),
      v_agg as (
        select lower(city) as city, count(*)::int as vips
        from marketing.vip_prospects
        group by lower(city)
      ),
      q_agg as (
        select lower(city) as city, count(*)::int as qr_batches
        from marketing.qr_batches
        group by lower(city)
      ),
      ev_agg as (
        select lower(city) as city, coalesce(sum(count), 0)::int as verified_signups
        from marketing.attribution_events
        where event_type in ('signup_verified_adult', 'signup_verified_18plus')
        group by lower(city)
      ),
      cities as (
        select city from c_agg
        union select city from t_agg
        union select city from d_agg
        union select city from v_agg
        union select city from q_agg
        union select city from ev_agg
      )
      select
        c.city,
        coalesce(ca.campaigns, 0)::int as campaigns,
        coalesce(ca.active_campaigns, 0)::int as active_campaigns,
        coalesce(ca.spent_cents, 0)::bigint as spent_cents,
        coalesce(ca.monthly_budget_cents, 0)::bigint as monthly_budget_cents,
        coalesce(ta.tasks, 0)::int as tasks,
        coalesce(da.deals_total, 0)::int as deals_total,
        coalesce(da.deals_live, 0)::int as deals_live,
        coalesce(va.vips, 0)::int as vips,
        coalesce(qa.qr_batches, 0)::int as qr_batches,
        coalesce(ea.verified_signups, 0)::int as verified_signups
      from cities c
      left join c_agg ca on ca.city = c.city
      left join t_agg ta on ta.city = c.city
      left join d_agg da on da.city = c.city
      left join v_agg va on va.city = c.city
      left join q_agg qa on qa.city = c.city
      left join ev_agg ea on ea.city = c.city
      order by c.city asc
    `;
    return allRows(rows).map((r) => ({
      city: asStr(r.city),
      campaigns: asNum(r.campaigns),
      activeCampaigns: asNum(r.active_campaigns),
      tasks: asNum(r.tasks),
      dealsLive: asNum(r.deals_live),
      dealsTotal: asNum(r.deals_total),
      vips: asNum(r.vips),
      qrBatches: asNum(r.qr_batches),
      verifiedSignups: asNum(r.verified_signups),
      spentCents: asNum(r.spent_cents),
      monthlyBudgetCents: asNum(r.monthly_budget_cents),
    }));
  }

  async recordApolloCredit(
    input: Omit<ApolloCreditLedgerEntry, "id" | "createdAt">,
    db = this.sql,
    coreCostApp?: BrandAppId,
  ): Promise<ApolloCreditLedgerEntry> {
    const now = new Date(this.clock.now());
    const rows = await db`
      insert into marketing.apollo_credit_ledger (
        campaign_id, operation, credits, cost_cents, cache_hit, dry_run, idempotency_key, created_at,
        core_cost_app_id, core_cost_due_at
      ) values (
        ${input.campaignId ?? null}, ${input.operation}, ${Math.max(0, Math.round(input.credits))},
        ${Math.max(0, Math.round(input.costCents))}, ${Boolean(input.cacheHit)},
        ${Boolean(input.dryRun)}, ${input.idempotencyKey}, ${now},
        ${coreCostApp ?? null}, ${coreCostApp ? now : null}
      )
      on conflict (idempotency_key) do update set
        idempotency_key = marketing.apollo_credit_ledger.idempotency_key
      returning *
    `;
    return this.mapApolloCredit(firstRow(rows)!);
  }

  holdApolloCredit(input: ApolloCreditHoldInput): Promise<ApolloCreditAdmission> {
    return this.sql.begin(async tx => {
      await tx`select pg_advisory_xact_lock(hashtextextended('marketing:apollo-credit', 0))`;
      const campaign = input.campaignId
        ? firstRow(await tx`select billing_armed, risk_dial, status from marketing.campaigns
            where id = ${input.campaignId} for share`)
        : undefined;
      const now = this.clock.now();
      const lockdown = campaign?.risk_dial === "lockdown" || campaign?.status === "paused";
      const cached = lockdown ? null : await this.getEnrichmentCache(input.lookupKey, now, tx);
      if (cached) return { kind: "cached", entry: cached };
      const denied = apolloHoldDenied(
        input,
        await this.getApolloCreditUsage(now, tx),
        !input.campaignId || campaign?.billing_armed === true || Boolean(input.allowUnarmedMockTwin),
        lockdown,
      );
      if (denied) return { kind: "blocked", reason: denied };
      const id = this.idGen();
      const held = await tx`
        insert into marketing.apollo_credit_holds (id, campaign_id, operation, lookup_key, cost_cents, created_at)
        values (${id}, ${input.campaignId}, ${input.operation}, ${input.lookupKey}, ${input.costCents}, ${new Date(now)})
        on conflict (operation, lookup_key) do nothing
        returning id
      `;
      return held.length ? { kind: "held", id } : { kind: "blocked", reason: "apollo_enrichment_pending" };
    });
  }

  async settleApolloCredit(id: string, credits: 0 | 1, cache?: EnrichmentCacheEntry, coreCostApp?: BrandAppId): Promise<void> {
    await this.sql.begin(async tx => {
      await tx`select pg_advisory_xact_lock(hashtextextended('marketing:apollo-credit', 0))`;
      const held = firstRow(await tx`
        delete from marketing.apollo_credit_holds where id = ${id}
        returning campaign_id, operation, cost_cents
      `);
      if (!held) return;
      if (cache) await this.upsertEnrichmentCache(cache, tx);
      await this.recordApolloCredit({
        campaignId: asStr(held.campaign_id) || null,
        operation: held.operation === "org_enrich" ? "org_enrich" : "people_match",
        credits,
        costCents: credits * asNum(held.cost_cents),
        cacheHit: false,
        dryRun: false,
        idempotencyKey: `${APOLLO_SETTLEMENT_KEY_PREFIX}${id}`,
      }, tx, credits ? coreCostApp : undefined);
    });
  }

  async getApolloCreditUsage(nowMs: number, db = this.sql): Promise<ApolloCreditUsageSummary> {
    const nowDate = new Date(nowMs);
    const day = nowDate.toISOString().slice(0, 10);
    const month = day.slice(0, 7);
    const dayStart = new Date(`${day}T00:00:00.000Z`);
    const dayEnd = new Date(dayStart.getTime() + 86_400_000);
    const monthStart = new Date(`${month}-01T00:00:00.000Z`);
    const monthEnd = new Date(Date.UTC(nowDate.getUTCFullYear(), nowDate.getUTCMonth() + 1, 1));
    const rows = await db`
      select
        coalesce(sum(credits) filter (where created_at >= ${dayStart} and created_at < ${dayEnd} and not dry_run and not cache_hit), 0)::int as daily_credits,
        coalesce(sum(credits) filter (where created_at >= ${monthStart} and created_at < ${monthEnd} and not dry_run and not cache_hit), 0)::int as monthly_credits,
        (select count(*)::int from marketing.apollo_credit_holds) as held_credits,
        count(*) filter (where created_at >= ${dayStart} and created_at < ${dayEnd} and operation = 'people_search' and not cache_hit)::int as daily_searches,
        coalesce(sum(cost_cents) filter (where created_at >= ${dayStart} and created_at < ${dayEnd} and not dry_run and not cache_hit), 0)::int as daily_cost_cents,
        coalesce(sum(cost_cents) filter (where created_at >= ${monthStart} and created_at < ${monthEnd} and not dry_run and not cache_hit), 0)::int as monthly_cost_cents,
        count(*) filter (where created_at >= ${dayStart} and created_at < ${dayEnd} and cache_hit)::int as cache_hits_today,
        count(*) filter (where created_at >= ${dayStart} and created_at < ${dayEnd})::int as total_calls_today
      from marketing.apollo_credit_ledger
      where created_at >= ${monthStart} and created_at < ${monthEnd}
    `;
    const r = firstRow(rows);
    const cacheHitsToday = asNum(r?.cache_hits_today);
    const totalCallsToday = asNum(r?.total_calls_today);
    return {
      day,
      month,
      creditsUsedToday: asNum(r?.daily_credits),
      creditsUsedMonth: asNum(r?.monthly_credits),
      creditsHeld: asNum(r?.held_credits),
      searchCallsToday: asNum(r?.daily_searches),
      cacheHitsToday,
      totalCallsToday,
      cacheHitRate: totalCallsToday > 0 ? Number((cacheHitsToday / totalCallsToday).toFixed(4)) : 0,
    };
  }

  async recordPlatformInteraction(
    input: Omit<PlatformInteractionRecord, "id" | "createdAt">,
  ): Promise<PlatformInteractionRecord> {
    const id = this.idGen();
    const now = new Date(this.clock.now());
    const rows = await this.sql`
      insert into marketing.platform_interactions (
        id, campaign_id, platform, channel_account_id, contact_hash,
        direction, interaction_kind, report_risk_score, outcome, created_at
      ) values (
        ${id}, ${input.campaignId ?? null}, ${input.platform}, ${input.channelAccountId ?? null},
        ${input.contactHash}, ${input.direction}, ${input.interactionKind},
        ${Math.max(0, Math.min(100, Math.round(input.reportRiskScore)))}, ${input.outcome}, ${now}
      )
      returning *
    `;
    return this.mapPlatformInteraction(firstRow(rows)!);
  }

  async listPlatformInteractions(filter?: {
    campaignId?: string;
    platform?: PlatformInteractionRecord["platform"];
    channelAccountId?: string;
    contactHash?: string;
    limit?: number;
    offset?: number;
  }): Promise<PlatformInteractionRecord[]> {
    const { limit, offset } = normalizePagination(filter);
    const rows = await this.sql`
      select * from marketing.platform_interactions
      where (${filter?.campaignId ?? null}::text is null or campaign_id = ${filter?.campaignId ?? null})
        and (${filter?.platform ?? null}::text is null or platform = ${filter?.platform ?? null})
        and (${filter?.channelAccountId ?? null}::text is null or channel_account_id = ${filter?.channelAccountId ?? null})
        and (${filter?.contactHash ?? null}::text is null or contact_hash = ${filter?.contactHash ?? null})
      order by created_at desc
      limit ${limit} offset ${offset}
    `;
    return allRows(rows).map((r) => this.mapPlatformInteraction(r));
  }

  async upsertIntakeCandidate(
    input: Omit<IntakeCandidateRecord, "id" | "createdAt" | "updatedAt" | "desireLane"> & {
      id?: string;
      desireLane?: DesireLaneId | null;
    },
  ): Promise<IntakeCandidateRecord> {
    const id = input.id ?? this.idGen();
    const now = new Date(this.clock.now());
    const breakdownJson = JSON.stringify(input.scoreBreakdown);
    const rows = await this.sql`
      insert into marketing.intake_candidates (
        id, campaign_id, city, target_app_id, desire_lane, source_platform,
        contact_hash, stated_age, quality_score, score_breakdown,
        value_delivered, explicit_positive_signal, invite_attempts, status,
        created_at, updated_at
      ) values (
        ${id}, ${input.campaignId ?? null}, ${input.city}, ${input.targetAppId},
        ${input.desireLane ?? null}, ${input.sourcePlatform}, ${input.contactHash},
        ${input.statedAge ?? null}, ${Math.max(0, Math.min(100, Math.round(input.qualityScore)))},
        ${breakdownJson}::text::jsonb, ${Boolean(input.valueDelivered)},
        ${Boolean(input.explicitPositiveSignal)}, ${Math.max(0, Math.round(input.inviteAttempts))},
        ${input.status}, ${now}, ${now}
      )
      on conflict (contact_hash) do update set
        campaign_id = coalesce(excluded.campaign_id, marketing.intake_candidates.campaign_id),
        city = excluded.city,
        target_app_id = excluded.target_app_id,
        desire_lane = coalesce(excluded.desire_lane, marketing.intake_candidates.desire_lane),
        source_platform = case
          when lower(excluded.source_platform) = any(${DATING_INTAKE_SOURCES}::text[])
            and not (lower(marketing.intake_candidates.source_platform) = any(${DATING_INTAKE_SOURCES}::text[]))
          then excluded.source_platform
          else marketing.intake_candidates.source_platform
        end,
        stated_age = case
          when marketing.intake_candidates.stated_age is null then excluded.stated_age
          when excluded.stated_age is null then marketing.intake_candidates.stated_age
          else least(marketing.intake_candidates.stated_age, excluded.stated_age)
        end,
        quality_score = excluded.quality_score,
        score_breakdown = excluded.score_breakdown,
        value_delivered = (marketing.intake_candidates.value_delivered or excluded.value_delivered),
        explicit_positive_signal = (marketing.intake_candidates.explicit_positive_signal or excluded.explicit_positive_signal),
        invite_attempts = greatest(marketing.intake_candidates.invite_attempts, excluded.invite_attempts),
        status = excluded.status,
        updated_at = excluded.updated_at
      returning *
    `;
    return this.mapIntakeCandidate(firstRow(rows)!);
  }

  async getIntakeCandidate(id: string): Promise<IntakeCandidateRecord | null> {
    const rows = await this.sql`
      select * from marketing.intake_candidates where id = ${id} limit 1
    `;
    const r = firstRow(rows);
    return r ? this.mapIntakeCandidate(r) : null;
  }

  async getIntakeCandidateByHash(contactHash: string): Promise<IntakeCandidateRecord | null> {
    const rows = await this.sql`
      select * from marketing.intake_candidates where contact_hash = ${contactHash} limit 1
    `;
    const r = firstRow(rows);
    return r ? this.mapIntakeCandidate(r) : null;
  }

  async listIntakeCandidates(filter?: {
    campaignId?: string;
    city?: string;
    status?: IntakeCandidateStatus;
    limit?: number;
    offset?: number;
  }): Promise<IntakeCandidateRecord[]> {
    const { limit, offset } = normalizePagination(filter);
    const rows = await this.sql`
      select * from marketing.intake_candidates
      where (${filter?.campaignId ?? null}::text is null or campaign_id = ${filter?.campaignId ?? null})
        and (${filter?.city ?? null}::text is null or city = ${filter?.city ?? null})
        and (${filter?.status ?? null}::text is null or status = ${filter?.status ?? null})
      order by quality_score desc, updated_at desc
      limit ${limit} offset ${offset}
    `;
    return allRows(rows).map((r) => this.mapIntakeCandidate(r));
  }

  async recordIntakeInvite(candidate: IntakeCandidateRecord): Promise<IntakeCandidateRecord | null> {
    const now = new Date(this.clock.now());
    const touchpointId = this.idGen();
    const rows = await this.sql`
      with invited as (
        update marketing.intake_candidates as candidate set
          value_delivered = true,
          explicit_positive_signal = true,
          invite_attempts = 1,
          status = 'invited',
          updated_at = ${now}
        where id = ${candidate.id} and invite_attempts = 0
          and contact_hash = ${candidate.contactHash}
          and campaign_id is not distinct from ${candidate.campaignId}
          and city = ${candidate.city}
          and target_app_id = ${candidate.targetAppId}
          and source_platform = ${candidate.sourcePlatform}
          and stated_age is not distinct from ${candidate.statedAge}
          and quality_score = ${candidate.qualityScore}
          and status = ${candidate.status}
          and not exists (
            select 1 from marketing.contact_suppression where contact_hash = candidate.contact_hash
          )
        returning *
      ), touchpoint as (
        insert into marketing.contact_touchpoints (
          id, contact_hash, campaign_id, surface, is_cold, replied, touched_at
        )
        select ${touchpointId}, contact_hash, campaign_id, 'intake', false, true, updated_at
        from invited
      )
      select * from invited
    `;
    const row = firstRow(rows);
    return row ? this.mapIntakeCandidate(row) : null;
  }

  async updateIntakeCandidate(
    id: string,
    patch: Partial<
      Pick<
        IntakeCandidateRecord,
        | "qualityScore"
        | "scoreBreakdown"
        | "valueDelivered"
        | "explicitPositiveSignal"
        | "inviteAttempts"
        | "status"
        | "statedAge"
      >
    >,
  ): Promise<IntakeCandidateRecord> {
    return this.sql.begin(async (tx) => {
      const existingRow = firstRow(
        await tx`select * from marketing.intake_candidates where id = ${id} for update`,
      );
      if (!existingRow) throw new Error(`Intake candidate not found: ${id}`);
      const existing = this.mapIntakeCandidate(existingRow);
      const now = new Date(this.clock.now());
      const nextAge =
        patch.statedAge !== undefined
          ? minAgeReading(existing.statedAge, patch.statedAge)
          : existing.statedAge;
      const nextScore =
        patch.qualityScore !== undefined
          ? Math.max(0, Math.min(100, Math.round(patch.qualityScore)))
          : existing.qualityScore;
      const nextBreakdown = patch.scoreBreakdown ?? existing.scoreBreakdown;
      const nextValueDelivered =
        patch.valueDelivered !== undefined ? Boolean(patch.valueDelivered) : existing.valueDelivered;
      const nextPositive =
        patch.explicitPositiveSignal !== undefined
          ? Boolean(patch.explicitPositiveSignal)
          : existing.explicitPositiveSignal;
      const nextAttempts =
        patch.inviteAttempts !== undefined
          ? Math.max(existing.inviteAttempts, Math.round(patch.inviteAttempts))
          : existing.inviteAttempts;
      const nextStatus = patch.status ?? existing.status;

      const rows = await tx`
        update marketing.intake_candidates set
          stated_age = ${nextAge},
          quality_score = ${nextScore},
          score_breakdown = ${JSON.stringify(nextBreakdown)}::text::jsonb,
          value_delivered = ${nextValueDelivered},
          explicit_positive_signal = ${nextPositive},
          invite_attempts = ${nextAttempts},
          status = ${nextStatus},
          updated_at = ${now}
        where id = ${id}
        returning *
      `;
      return this.mapIntakeCandidate(firstRow(rows)!);
    });
  }

  async getRuntimeState<T = Record<string, unknown>>(stateKey: string): Promise<T | null> {
    const key = stateKey.trim();
    if (!key) return null;
    const rows = await this.sql`
      select state_json from marketing.runtime_state where state_key = ${key} limit 1
    `;
    const r = firstRow(rows);
    if (!r) return null;
    const raw = r.state_json;
    if (typeof raw === "string") {
      try {
        return JSON.parse(raw) as T;
      } catch {
        return null;
      }
    }
    return (raw ?? null) as T | null;
  }

  async setRuntimeState(stateKey: string, state: unknown): Promise<void> {
    const key = stateKey.trim();
    if (!key) throw new Error("Runtime state key is required");
    const now = new Date(this.clock.now());
    const payload = JSON.stringify(state ?? {});
    await this.sql`
      insert into marketing.runtime_state (state_key, state_json, updated_at)
      values (${key}, ${payload}::text::jsonb, ${now})
      on conflict (state_key) do update set
        state_json = excluded.state_json,
        updated_at = excluded.updated_at
    `;
  }

  async deleteRuntimeState(stateKey: string): Promise<void> {
    const key = stateKey.trim();
    if (!key) return;
    await this.sql`delete from marketing.runtime_state where state_key = ${key}`;
  }

  async verifyDtmfChallengeAtomic<TChallenge extends { failedAttempts?: number }>(
    stateKey: string,
    verifyFn: (challenge: TChallenge) => { readonly verified: boolean; readonly reason?: string },
    maxFailedAttempts: number,
  ): Promise<{ readonly verified: boolean; readonly reason?: string }> {
    const key = stateKey.trim();
    if (!key) return { verified: false, reason: "dtmf_challenge_missing_or_expired" };
    return this.sql.begin(async (tx) => {
      const row = firstRow(
        await tx`select state_json from marketing.runtime_state where state_key = ${key} for update`,
      );
      if (!row) return { verified: false, reason: "dtmf_challenge_missing_or_expired" };
      const challenge = this.parseJsonRecord(row.state_json) as unknown as TChallenge;
      const priorFailures = challenge.failedAttempts ?? 0;
      if (priorFailures >= maxFailedAttempts) {
        await tx`delete from marketing.runtime_state where state_key = ${key}`;
        return { verified: false, reason: "dtmf_max_attempts_exceeded" };
      }
      const res = verifyFn(challenge);
      if (res.verified || res.reason === "dtmf_challenge_expired") {
        await tx`delete from marketing.runtime_state where state_key = ${key}`;
        return res;
      }
      const nextFailures = priorFailures + 1;
      if (nextFailures >= maxFailedAttempts) {
        await tx`delete from marketing.runtime_state where state_key = ${key}`;
        return { verified: false, reason: "dtmf_max_attempts_exceeded" };
      }
      const now = new Date(this.clock.now());
      const payload = JSON.stringify({ ...challenge, failedAttempts: nextFailures });
      await tx`
        update marketing.runtime_state
        set state_json = ${payload}::text::jsonb, updated_at = ${now}
        where state_key = ${key}
      `;
      return res;
    });
  }

  async applyBanditObservationAtomic(
    campaignId: string,
    computeUpdate: (arms: BanditArm[]) => UpsertBanditArmInput | null,
  ): Promise<BanditArm | null> {
    return this.sql.begin(async (tx) => {
      const rows = await tx`
        select * from marketing.bandit_arms
        where campaign_id = ${campaignId}
        order by arm_key asc
        for update
      `;
      const arms = allRows(rows).map((r) => this.mapBanditArm(r));
      const input = computeUpdate(arms);
      if (!input) return null;
      const id = input.id ?? this.idGen();
      const now = new Date(this.clock.now());
      const hasDesireLane = input.desireLane !== undefined;
      const hasAlpha = input.alpha !== undefined;
      const hasBeta = input.beta !== undefined;
      const hasWeight = input.weight !== undefined;
      const hasSpend = input.spendCents !== undefined;
      const hasSignups = input.signups !== undefined;
      const hasVerifiedOutcomes = input.verifiedOutcomes !== undefined;
      const hasStopEvents = input.stopEvents !== undefined;
      const hasTotalContacts = input.totalContacts !== undefined;
      const hasStatus = input.status !== undefined;
      const updated = await tx`
        insert into marketing.bandit_arms (
          id, campaign_id, arm_key, label, track, desire_lane, alpha, beta, weight,
          spend_cents, signups, verified_outcomes, stop_events, total_contacts, status, updated_at
        ) values (
          ${id}, ${input.campaignId}, ${input.armKey}, ${input.label}, ${input.track},
          ${input.desireLane ?? null},
          ${input.alpha ?? 1}, ${input.beta ?? 1}, ${input.weight ?? 0},
          ${input.spendCents ?? 0}, ${input.signups ?? 0}, ${input.verifiedOutcomes ?? 0},
          ${input.stopEvents ?? 0}, ${input.totalContacts ?? 0}, ${input.status ?? "active"}, ${now}
        )
        on conflict (campaign_id, arm_key) do update set
          label = excluded.label,
          track = excluded.track,
          desire_lane = case when ${hasDesireLane} then excluded.desire_lane else marketing.bandit_arms.desire_lane end,
          alpha = case when ${hasAlpha} then excluded.alpha else marketing.bandit_arms.alpha end,
          beta = case when ${hasBeta} then excluded.beta else marketing.bandit_arms.beta end,
          weight = case when ${hasWeight} then excluded.weight else marketing.bandit_arms.weight end,
          spend_cents = case when ${hasSpend} then excluded.spend_cents else marketing.bandit_arms.spend_cents end,
          signups = case when ${hasSignups} then excluded.signups else marketing.bandit_arms.signups end,
          verified_outcomes = case when ${hasVerifiedOutcomes} then excluded.verified_outcomes else marketing.bandit_arms.verified_outcomes end,
          stop_events = case when ${hasStopEvents} then excluded.stop_events else marketing.bandit_arms.stop_events end,
          total_contacts = case when ${hasTotalContacts} then excluded.total_contacts else marketing.bandit_arms.total_contacts end,
          status = case when ${hasStatus} then excluded.status else marketing.bandit_arms.status end,
          updated_at = excluded.updated_at
        returning *
      `;
      return this.mapBanditArm(firstRow(updated)!);
    });
  }

  async upsertAnalyticsRollup(input: {
    rollupKey: string;
    rollupKind: AnalyticsRollupKind;
    city?: string | null;
    appId?: string | null;
    bucketDay?: string | null;
    metrics: Record<string, unknown>;
  }): Promise<AnalyticsRollupRecord> {
    const key = input.rollupKey.trim();
    if (!key) throw new Error("rollupKey is required");
    const now = new Date(this.clock.now());
    const city = input.city?.trim().toLowerCase() || null;
    const appId = input.appId?.trim().toLowerCase() || null;
    const bucketDay = input.bucketDay?.trim() || null;
    const payload = JSON.stringify(input.metrics ?? {});
    const rows = await this.sql`
      insert into marketing.analytics_rollups (
        rollup_key, rollup_kind, city, app_id, bucket_day, metrics_json, updated_at
      ) values (
        ${key}, ${input.rollupKind}, ${city}, ${appId}, ${bucketDay}, ${payload}::text::jsonb, ${now}
      )
      on conflict (rollup_key) do update set
        rollup_kind = excluded.rollup_kind,
        city = excluded.city,
        app_id = excluded.app_id,
        bucket_day = excluded.bucket_day,
        metrics_json = excluded.metrics_json,
        updated_at = excluded.updated_at
      returning *
    `;
    const r = firstRow(rows)!;
    return {
      rollupKey: String(r.rollup_key),
      rollupKind: String(r.rollup_kind) as AnalyticsRollupKind,
      city: asOptStr(r.city),
      appId: asOptStr(r.app_id),
      bucketDay: asOptStr(r.bucket_day),
      metrics: toJsonObj(r.metrics_json),
      updatedAt: toIso(r.updated_at),
    };
  }

  async getAnalyticsRollup(rollupKey: string): Promise<AnalyticsRollupRecord | null> {
    const key = rollupKey.trim();
    if (!key) return null;
    const rows = await this.sql`
      select * from marketing.analytics_rollups where rollup_key = ${key} limit 1
    `;
    const r = firstRow(rows);
    if (!r) return null;
    return {
      rollupKey: String(r.rollup_key),
      rollupKind: String(r.rollup_kind) as AnalyticsRollupKind,
      city: asOptStr(r.city),
      appId: asOptStr(r.app_id),
      bucketDay: asOptStr(r.bucket_day),
      metrics: toJsonObj(r.metrics_json),
      updatedAt: toIso(r.updated_at),
    };
  }

  async listAnalyticsRollups(filter?: {
    rollupKind?: AnalyticsRollupKind;
    city?: string;
    limit?: number;
  }): Promise<AnalyticsRollupRecord[]> {
    const limit = Math.max(1, Math.min(500, filter?.limit ?? 100));
    const kind = filter?.rollupKind ?? null;
    const city = filter?.city?.trim().toLowerCase() ?? null;
    const rows = await this.sql`
      select * from marketing.analytics_rollups
      where (${kind}::text is null or rollup_kind = ${kind})
        and (${city}::text is null or city = ${city})
      order by updated_at desc
      limit ${limit}
    `;
    return (rows as unknown as Row[]).map((r) => ({
      rollupKey: String(r.rollup_key),
      rollupKind: String(r.rollup_kind) as AnalyticsRollupKind,
      city: asOptStr(r.city),
      appId: asOptStr(r.app_id),
      bucketDay: asOptStr(r.bucket_day),
      metrics: toJsonObj(r.metrics_json),
      updatedAt: toIso(r.updated_at),
    }));
  }

  async upsertTrajectoryManifest(
    input: PersistedTrajectoryManifestInput,
  ): Promise<PersistedTrajectoryManifest> {
    const traceId = input.traceId.trim();
    if (!traceId) throw new Error("traceId is required");
    const now = new Date(this.clock.now());
    const appId = input.appId?.trim() || "marketing";
    const kind = input.kind?.trim() || "agent_turn";
    const entityId = input.entityId ?? null;
    const status = input.status?.trim() || "ok";
    const startedAt = Math.round(input.startedAt);
    const endedAt = input.endedAt != null ? Math.round(input.endedAt) : null;
    const spanCount = Math.max(0, Math.round(input.spanCount ?? 0));
    const flags = [...(input.flags ?? [])];
    const payload = JSON.stringify(input.manifest ?? {});
    const rows = await this.sql`
      insert into marketing.trajectory_manifests (
        trace_id, app_id, kind, entity_id, status, started_at, ended_at, span_count, flags, manifest_json, updated_at
      ) values (
        ${traceId}, ${appId}, ${kind}, ${entityId}, ${status}, ${startedAt}, ${endedAt}, ${spanCount}, ${flags}::text[], ${payload}::text::jsonb, ${now}
      )
      on conflict (trace_id) do update set
        app_id = excluded.app_id,
        kind = excluded.kind,
        entity_id = excluded.entity_id,
        status = excluded.status,
        started_at = excluded.started_at,
        ended_at = excluded.ended_at,
        span_count = excluded.span_count,
        flags = excluded.flags,
        manifest_json = excluded.manifest_json,
        updated_at = excluded.updated_at
      returning *
    `;
    const r = firstRow(rows)!;
    return {
      traceId: String(r.trace_id),
      appId: String(r.app_id),
      kind: String(r.kind),
      entityId: asOptStr(r.entity_id),
      status: String(r.status),
      startedAt: Number(r.started_at),
      endedAt: r.ended_at != null ? Number(r.ended_at) : null,
      spanCount: Number(r.span_count ?? 0),
      flags: Array.isArray(r.flags) ? r.flags.map(String) : [],
      manifest: toJsonObj(r.manifest_json),
      updatedAt: toIso(r.updated_at),
    };
  }

  async getTrajectoryManifest(traceId: string): Promise<PersistedTrajectoryManifest | null> {
    const id = traceId.trim();
    if (!id) return null;
    const rows = await this.sql`
      select * from marketing.trajectory_manifests where trace_id = ${id} limit 1
    `;
    const r = firstRow(rows);
    if (!r) return null;
    return {
      traceId: String(r.trace_id),
      appId: String(r.app_id),
      kind: String(r.kind),
      entityId: asOptStr(r.entity_id),
      status: String(r.status),
      startedAt: Number(r.started_at),
      endedAt: r.ended_at != null ? Number(r.ended_at) : null,
      spanCount: Number(r.span_count ?? 0),
      flags: Array.isArray(r.flags) ? r.flags.map(String) : [],
      manifest: toJsonObj(r.manifest_json),
      updatedAt: toIso(r.updated_at),
    };
  }

  async listTrajectoryManifests(filter?: {
    appId?: string;
    kind?: string;
    status?: string;
    flag?: string;
    limit?: number;
  }): Promise<PersistedTrajectoryManifest[]> {
    const limit = Math.max(1, Math.min(500, filter?.limit ?? 50));
    const appId = filter?.appId ?? null;
    const kind = filter?.kind ?? null;
    const status = filter?.status ?? null;
    const flag = filter?.flag ?? null;
    const rows = await this.sql`
      select * from marketing.trajectory_manifests
      where (${appId}::text is null or app_id = ${appId})
        and (${kind}::text is null or kind = ${kind})
        and (${status}::text is null or status = ${status})
        and (${flag}::text is null or ${flag} = any(flags))
      order by started_at desc
      limit ${limit}
    `;
    return (rows as unknown as Row[]).map((r) => ({
      traceId: String(r.trace_id),
      appId: String(r.app_id),
      kind: String(r.kind),
      entityId: asOptStr(r.entity_id),
      status: String(r.status),
      startedAt: Number(r.started_at),
      endedAt: r.ended_at != null ? Number(r.ended_at) : null,
      spanCount: Number(r.span_count ?? 0),
      flags: Array.isArray(r.flags) ? r.flags.map(String) : [],
      manifest: toJsonObj(r.manifest_json),
      updatedAt: toIso(r.updated_at),
    }));
  }

  async createAdCampaign(input: CreateAdCampaignInput): Promise<AdCampaignRecord> {
    const id = input.id?.trim() || defaultId();
    const now = new Date(this.clock.now());
    const city = input.city.trim().toLowerCase() || "nyc";
    const status = input.status ?? "active";
    const metadataJson = JSON.stringify(input.metadata ?? {});
    const rows = await this.sql`
      insert into marketing.ad_campaigns (
        id, platform, app_id, city, name, daily_budget_cents, destination_url, status, external_ref, campaign_id, metadata, created_at, updated_at
      ) values (
        ${id}, ${input.platform}, ${input.appId}, ${city}, ${input.name.trim()},
        ${Math.max(1, Math.round(input.dailyBudgetCents))}, ${input.destinationUrl.trim()},
        ${status}, ${input.externalRef ?? null}, ${input.campaignId ?? null},
        ${metadataJson}::text::jsonb, ${now}, ${now}
      )
      returning *
    `;
    const r = firstRow(rows)!;
    return {
      id: String(r.id),
      platform: String(r.platform) as AdCampaignPlatform,
      appId: String(r.app_id) as AppId,
      city: String(r.city),
      name: String(r.name),
      dailyBudgetCents: Number(r.daily_budget_cents),
      destinationUrl: String(r.destination_url),
      status: String(r.status) as AdCampaignStatus,
      externalRef: asOptStr(r.external_ref),
      campaignId: asOptStr(r.campaign_id),
      metadata: toJsonObj(r.metadata),
      createdAt: toIso(r.created_at),
      updatedAt: toIso(r.updated_at),
    };
  }

  async getAdCampaign(id: string): Promise<AdCampaignRecord | null> {
    const rows = await this.sql`select * from marketing.ad_campaigns where id = ${id.trim()} limit 1`;
    const r = firstRow(rows);
    if (!r) return null;
    return {
      id: String(r.id),
      platform: String(r.platform) as AdCampaignPlatform,
      appId: String(r.app_id) as AppId,
      city: String(r.city),
      name: String(r.name),
      dailyBudgetCents: Number(r.daily_budget_cents),
      destinationUrl: String(r.destination_url),
      status: String(r.status) as AdCampaignStatus,
      externalRef: asOptStr(r.external_ref),
      campaignId: asOptStr(r.campaign_id),
      metadata: toJsonObj(r.metadata),
      createdAt: toIso(r.created_at),
      updatedAt: toIso(r.updated_at),
    };
  }

  async listAdCampaigns(filter?: {
    platform?: AdCampaignPlatform;
    status?: AdCampaignStatus;
    city?: string;
    limit?: number;
  }): Promise<AdCampaignRecord[]> {
    const limit = Math.max(1, Math.min(500, filter?.limit ?? 100));
    const platform = filter?.platform ?? null;
    const status = filter?.status ?? null;
    const city = filter?.city?.trim().toLowerCase() ?? null;
    const rows = await this.sql`
      select * from marketing.ad_campaigns
      where (${platform}::text is null or platform = ${platform})
        and (${status}::text is null or status = ${status})
        and (${city}::text is null or city = ${city})
      order by created_at desc
      limit ${limit}
    `;
    return (rows as unknown as Row[]).map((r) => ({
      id: String(r.id),
      platform: String(r.platform) as AdCampaignPlatform,
      appId: String(r.app_id) as AppId,
      city: String(r.city),
      name: String(r.name),
      dailyBudgetCents: Number(r.daily_budget_cents),
      destinationUrl: String(r.destination_url),
      status: String(r.status) as AdCampaignStatus,
      externalRef: asOptStr(r.external_ref),
      campaignId: asOptStr(r.campaign_id),
      metadata: toJsonObj(r.metadata),
      createdAt: toIso(r.created_at),
      updatedAt: toIso(r.updated_at),
    }));
  }

  async updateAdCampaignStatus(
    id: string,
    patch: { status: AdCampaignStatus; externalRef?: string | null; metadata?: Record<string, unknown> },
  ): Promise<AdCampaignRecord> {
    return this.sql.begin(async (tx) => {
      const existingRow = firstRow(
        await tx`select * from marketing.ad_campaigns where id = ${id} for update`,
      );
      if (!existingRow) throw new Error(`Ad campaign not found: ${id}`);
      const existingMeta = toJsonObj(existingRow.metadata);
      const existingRef = asOptStr(existingRow.external_ref);
      const now = new Date(this.clock.now());
      const nextRef = patch.externalRef !== undefined ? patch.externalRef : existingRef;
      const nextMeta = JSON.stringify(patch.metadata ? { ...existingMeta, ...patch.metadata } : existingMeta);
      const rows = await tx`
        update marketing.ad_campaigns
        set status = ${patch.status},
            external_ref = ${nextRef},
            metadata = ${nextMeta}::text::jsonb,
            updated_at = ${now}
        where id = ${id}
        returning *
      `;
      const r = firstRow(rows)!;
      return {
        id: String(r.id),
        platform: String(r.platform) as AdCampaignPlatform,
        appId: String(r.app_id) as AppId,
        city: String(r.city),
        name: String(r.name),
        dailyBudgetCents: Number(r.daily_budget_cents),
        destinationUrl: String(r.destination_url),
        status: String(r.status) as AdCampaignStatus,
        externalRef: asOptStr(r.external_ref),
        campaignId: asOptStr(r.campaign_id),
        metadata: toJsonObj(r.metadata),
        createdAt: toIso(r.created_at),
        updatedAt: toIso(r.updated_at),
      };
    });
  }

  async resolveDeviceTakeover(
    deviceId: string,
    input?: { resolution?: "completed" | "dismissed"; note?: string | null },
  ): Promise<DeviceNode> {
    const trimmedId = deviceId.trim();
    return this.sql.begin(async (tx) => {
      const existingRow = firstRow(
        await tx`select * from marketing.devices where id = ${trimmedId} for update`,
      );
      if (!existingRow) throw new Error(`Device not found: ${deviceId}`);
      const now = new Date(this.clock.now());
      const currentDay = deviceActionUtcDay(now.getTime());
      const existing = this.mapDevice(existingRow, currentDay);
      const nextStatus = deriveDeviceTelemetryStatus(
        true,
        existing.batteryPct,
        existing.tempC,
        "online",
        false,
      );
      const rows = await tx`
        update marketing.devices
        set status = ${nextStatus},
            lease_holder = null,
            lease_expires_at = null,
            last_seen_at = ${now}
        where id = ${existing.id}
        returning *
      `;
      if (input?.resolution || input?.note) {
        const stateKey = `device_takeover_resolution:${existing.id}`;
        const payload = JSON.stringify({
          resolution: input.resolution ?? "completed",
          note: input.note ?? null,
          resolvedAt: now.toISOString(),
        });
        await tx`
          insert into marketing.runtime_state (state_key, state_json, updated_at)
          values (${stateKey}, ${payload}::text::jsonb, ${now})
          on conflict (state_key) do update set
            state_json = excluded.state_json,
            updated_at = excluded.updated_at
        `;
      }
      return this.mapDevice(firstRow(rows)!, currentDay);
    });
  }
}
