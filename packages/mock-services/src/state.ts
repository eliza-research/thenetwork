import { hash32, Rng, SimClock, type Clock } from "@thenetwork/core";
import {
  createLivingWorldEngine,
  type LivingWorldEngine,
  type LivingWorldEngineOptions,
} from "./world/index.ts";

export type MockServiceName =
  | "x"
  | "instagram"
  | "tiktok"
  | "reddit"
  | "linkedin"
  | "discord"
  | "youtube_shorts"
  | "blooio"
  | "twilio"
  | "resend"
  | "sendgrid"
  | "postmark"
  | "agentmail"
  | "smtp"
  | "meta_ads"
  | "google_ads"
  | "tiktok_ads"
  | "reddit_ads"
  | "x_ads"
  | "s3"
  | "beacon"
  | "dub"
  | "luma"
  | "stripe"
  | "apollo"
  | "gmail_web"
  | "llm"
  | "wda"
  | "ops"
  | "elevenlabs"
  | "hedra"
  | "heygen"
  | "kling"
  | "runway"
  | "lob"
  | "printful"
  | "fourover"
  | "tremendous"
  | "discovery"
  | "public_events"
  | "turnstile"
  | "workers_ai"
  | "venues"
  | "rentahuman"
  | "cloud_auth"
  | "cf_access"
  | "devices"
  | "jobs"
  | "upwork"
  | "yc"
  | "dating"
  | "events"
  | "exchange"
  | "web"
  | "telemetry"
  | "osm_tiles"
  | "tiles"
  | "webhooks_sink"
  | "work_comms"
  | "citizens"
  | "corp_video_avatar"
  | "corp_sponsorship"
  | "corp_compute_pool"
  | "corp_missions"
  | "corp_evolution"
  | "corp_treasury"
  | "corp_demand_exchange"
  | "corp_channels"
  | "corp_gpu_github"
  | "age_assurance";

export type MockServiceGroupName = "social" | "email" | "ads" | "corp";

export const MOCK_SERVICE_GROUPS: Readonly<Record<MockServiceGroupName, readonly MockServiceName[]>> = {
  social: ["x", "instagram", "tiktok", "reddit", "linkedin", "discord", "youtube_shorts"],
  email: ["resend", "sendgrid", "postmark", "agentmail", "smtp", "gmail_web"],
  ads: ["meta_ads", "google_ads", "tiktok_ads", "reddit_ads", "x_ads"],
  corp: [
    "corp_video_avatar",
    "corp_sponsorship",
    "corp_compute_pool",
    "corp_missions",
    "corp_evolution",
    "corp_treasury",
    "corp_demand_exchange",
    "corp_channels",
    "corp_gpu_github",
  ],
};

export function normalizeMockServiceTag(raw: string): string {
  return raw.trim().toLowerCase().replaceAll("-", "_");
}

const OPS_SUBSERVICE_NAMES: readonly MockServiceName[] = [
  "ops",
  "elevenlabs",
  "hedra",
  "heygen",
  "kling",
  "runway",
  "lob",
  "printful",
  "fourover",
  "tremendous",
];

export function expandMockServiceFilter(service: string): ReadonlySet<string> {
  const norm = normalizeMockServiceTag(service);
  if (norm in MOCK_SERVICE_GROUPS) {
    return new Set<string>([norm, ...MOCK_SERVICE_GROUPS[norm as MockServiceGroupName]]);
  }
  if (norm === "ops") {
    return new Set<string>(OPS_SUBSERVICE_NAMES);
  }
  return new Set<string>([norm]);
}

export function mockServiceMatches(filter: string, target: string): boolean {
  const normFilter = normalizeMockServiceTag(filter);
  if (normFilter === "*") return true;
  const normTarget = normalizeMockServiceTag(target);
  if (normFilter === normTarget) return true;
  if (normFilter === "ops") {
    return (OPS_SUBSERVICE_NAMES as readonly string[]).includes(normTarget);
  }
  if (normFilter in MOCK_SERVICE_GROUPS) {
    return (MOCK_SERVICE_GROUPS[normFilter as MockServiceGroupName] as readonly string[]).includes(normTarget);
  }
  return false;
}

export type SocialPlatform = "x" | "instagram" | "tiktok" | "reddit" | "linkedin" | "discord" | "youtube_shorts";

export interface SocialAccountState {
  platform: SocialPlatform;
  handle: string;
  userId: string;
  warmupDays: number;
  reputation: number;
  shadowbanned: boolean;
  locked: boolean;
  captchaRequired: boolean;
  spamReports: number;
}

export interface SocialPostRecord {
  id: string;
  platform: SocialPlatform;
  authorHandle: string;
  text: string;
  channelOrSubreddit?: string;
  createdAtMs: number;
  shadowbanned: boolean;
  impressions: number;
  likes: number;
  replies: number;
  clicks: number;
  shares: number;
  status: "published" | "under_review" | "removed" | "processing";
  comments: Array<{ id: string; author: string; text: string; createdAtMs: number }>;
}

export interface SocialMediaContainerRecord {
  id: string;
  platform: SocialPlatform;
  authorHandle: string;
  caption: string;
  mediaType: string;
  imageUrl?: string;
  videoUrl?: string;
  publishedPostId?: string;
  createdAtMs: number;
}

export interface SocialDmChannelRecord {
  channelId: string;
  platform: SocialPlatform;
  recipientId: string;
  createdAtMs: number;
}

export interface SocialDmRecord {
  id: string;
  platform: SocialPlatform;
  fromHandle: string;
  toHandle: string;
  text: string;
  createdAtMs: number;
  delivered: boolean;
  inmail?: boolean;
  requestStatus?: "accepted" | "pending" | "ignored" | "blocked";
}

export interface LinkedInInvitationRecord {
  id: string;
  fromHandle?: string;
  toHandle?: string;
  toCitizenId?: string;
  note?: string;
  invitee?: string;
  handle?: string;
  message?: string;
  campaignId?: string;
  status: "pending" | "accepted" | "ignored" | "declined" | "withdrawn" | "blocked";
  createdAtMs: number;
  updatedAtMs: number;
}

export interface SocialFollowRecord {
  platform: SocialPlatform;
  followerHandle: string;
  targetHandle: string;
  status: "following" | "blocked";
  createdAtMs: number;
}

export interface SocialDmRequestRecord {
  id: string;
  platform: SocialPlatform;
  fromHandle: string;
  toHandle: string;
  text: string;
  status: "pending" | "accepted" | "ignored" | "blocked";
  createdAtMs: number;
  updatedAtMs: number;
}

export interface LinkedInConnectionRecord {
  id: string;
  handle: string;
  invitee: string;
  status: "accepted";
  updatedAtMs: number;
}

export interface BlooioLineState {
  phoneNumber: string;
  isActive: boolean;
  suspended: boolean;
  status: "active" | "reply_only" | "new_conversations_paused" | "account_review";
  planKind: "shared" | "dedicated" | "inbound" | "trial" | "2fa";
  dailyOutboundCount: number;
  dailyNewConversations: number;
}

export interface BlooioMessageRecord {
  id: string;
  chatId: string;
  from: string;
  to: string;
  text: string;
  attachments: string[];
  protocol: "imessage" | "sms" | "rcs";
  status: "queued" | "sent" | "delivered" | "read" | "failed";
  idempotencyKey?: string;
  bodyHash?: string;
  createdAtMs: number;
  direction: "outbound" | "inbound";
}

export interface BlooioConversationState {
  chatId: string;
  recipient: string;
  unansweredOutbound: number;
  optedOut: boolean;
  lastOutboundAtMs?: number;
  lastInboundAtMs?: number;
}

export interface EmailDomainState {
  domain: string;
  sentCount: number;
  deliveredCount: number;
  bouncedCount: number;
  complaintCount: number;
  unsubscribeCount: number;
  reputationScore: number;
}

export interface EmailMessageRecord {
  id: string;
  provider: "resend" | "sendgrid" | "postmark" | "agentmail" | "smtp";
  from: string;
  to: string[];
  subject: string;
  text: string;
  html?: string;
  inboxId?: string;
  idempotencyKey?: string;
  status: "sent" | "delivered" | "bounced" | "soft_bounced" | "complained" | "unsubscribed";
  bounceType?: "hard" | "soft";
  direction?: "outbound" | "inbound";
  inReplyTo?: string;
  autoReply?: boolean;
  headers?: Record<string, string>;
  opened: boolean;
  clicked: boolean;
  createdAtMs: number;
}

export interface AdCampaignState {
  id: string;
  platform: "meta_ads" | "google_ads" | "tiktok_ads" | "reddit_ads" | "x_ads";
  accountId: string;
  name: string;
  city: string;
  desireLane: string;
  dailyBudgetCents: number;
  spentCents: number;
  impressions: number;
  clicks: number;
  conversions: number;
  frequency: number;
  creativeRotations: number;
  destinationUrl: string;
  status: "ACTIVE" | "PAUSED";
  createdAtMs: number;
}

export interface S3StoredObject {
  key: string;
  body: Uint8Array;
  etag: string;
  contentType: string;
  lastModifiedIso: string;
}

export interface S3MultipartUpload {
  uploadId: string;
  bucket: string;
  key: string;
  contentType: string;
  parts: Map<number, { etag: string; body: Uint8Array }>;
  initiatedAtMs: number;
}

export interface DubLinkRecord {
  id: string;
  domain: string;
  key: string;
  shortLink: string;
  destinationUrl: string;
  externalId?: string;
  tags: string[];
  clicks: number;
  createdAtMs: number;
  updatedAtMs: number;
}

export interface BeaconEventRecord {
  id: string;
  atMs: number;
  brand: string;
  city: string;
  event: string;
  path: string;
  referrer: string;
  utmSource: string;
  utmCampaign: string;
  armId: string;
  qrBatchCode: string;
  desireLane: string;
  sessionHash: string;
  referrerCode?: string;
}

export interface WebhookSubscription {
  id: string;
  service:
    | "blooio"
    | "resend"
    | "sendgrid"
    | "postmark"
    | "luma"
    | "twilio"
    | "dub"
    | "stripe"
    | "x"
    | "instagram"
    | "tiktok"
    | "reddit"
    | "linkedin"
    | "discord"
    | "youtube_shorts"
    | "rentahuman"
    | "tremendous"
    | "work_comms"
    | "dating"
    | "exchange"
    | "events"
    | "jobs"
    | "upwork"
    | "yc"
    | "ads"
    | "corp_video_avatar"
    | "corp_sponsorship"
    | "corp_compute_pool"
    | "corp_missions"
    | "corp_evolution"
    | "corp_treasury"
    | "corp_demand_exchange"
    | "corp_channels"
    | "corp_gpu_github";
  url: string;
  secret: string;
  events: string[];
  active: boolean;
}

export interface OpsRecord {
  id: string;
  provider: string;
  kind: string;
  idempotencyKey?: string;
  payload: Record<string, unknown>;
  createdAtMs: number;
}

export interface OpsIdempotencyEntry {
  bodyHash: string;
  status: number;
  response: Record<string, unknown>;
}

export interface StripeTransferReversalRecord {
  id: string;
  object: "transfer_reversal";
  amount: number;
  currency: string;
  transfer: string;
  created: number;
}

export interface StripeTransferRecord {
  id: string;
  object: "transfer";
  amount: number;
  amount_reversed: number;
  currency: string;
  destination: string;
  reversed: boolean;
  description?: string;
  transfer_group?: string;
  metadata: Record<string, string>;
  created: number;
  reversals: StripeTransferReversalRecord[];
}

export interface RentAHumanBountyRecord {
  bountyId: string;
  title: string;
  brief: string;
  city: string;
  neighborhood: string;
  budgetCents: number;
  status: "open" | "claimed" | "proof_submitted" | "approved" | "rejected";
  workerId?: string;
  proofUrl?: string;
  createdAtMs: number;
  updatedAtMs: number;
}

export type GmailWebFaultKind = "none" | "captcha" | "session_expired" | "account_mismatch";

export interface GmailWebSentRecord {
  slot: string;
  account: string;
  threadId: string;
  to: string[];
  subject: string;
  bodyText: string;
  bodyHtml: string;
  attachments: string[];
  sentAtMs: number;
}

export interface GmailWebRowRecord {
  id: string;
  bucket: "inbox" | "bounce" | "sent";
  fromEmail: string;
  fromName: string;
  subject: string;
  snippet: string;
  threadId: string;
  receivedLabel: string;
  bouncedRecipient?: string;
  kind?: string;
  createdAtMs: number;
}

export interface GmailWebState {
  accountsBySlot: Record<string, string>;
  googleOneSlots: string[];
  collapseRecipients: boolean;
  showPreexistingDraft: boolean;
  fault: GmailWebFaultKind;
  sent: GmailWebSentRecord[];
  rows: GmailWebRowRecord[];
}

export interface WdaSessionRecord {
  sessionId: string;
  capabilities: Record<string, unknown>;
  activeBundleId?: string;
  createdAtMs: number;
}

export interface WdaActionRecord {
  id: string;
  sessionId: string;
  kind: "create_session" | "delete_session" | "tap" | "keys" | "apps_launch" | "screenshot" | "battery_info";
  payload?: Record<string, unknown>;
  atMs: number;
}

export interface WdaState {
  osVersion: string;
  batteryLevel: number;
  sessions: Map<string, WdaSessionRecord>;
  actions: WdaActionRecord[];
  closedSessions: number;
}

export interface ApolloOrganizationRecord {
  id: string;
  name: string;
  primary_domain: string;
  website_url: string;
  industry: string;
  estimated_num_employees: number;
  city: string;
  state: string;
  country: string;
}

export interface ApolloPhoneNumberRecord {
  raw_number: string;
  sanitized_number: string;
  type: "mobile" | "work_direct" | "voip" | "landline";
  status: "valid_number" | "no_status";
}

export interface ApolloPersonRecord {
  id: string;
  person_id?: string;
  citizen_id?: string;
  first_name: string;
  last_name: string;
  name: string;
  title: string;
  headline: string;
  email: string;
  email_status:
    | "verified"
    | "catch_all"
    | "invalid"
    | "bounce"
    | "guessed"
    | "unavailable"
    | "hard_bounce"
    | "soft_bounce"
    | "role"
    | "unverified"
    | "personal";
  linkedin_url: string;
  phone_numbers?: Array<ApolloPhoneNumberRecord | {
    raw_number: string;
    sanitized_number: string;
    type: "mobile" | "voip" | "landline";
    status?: string;
    carrier_name?: string;
    sms_pumping_risk_score?: number;
  }>;
  is_high_school_minor?: boolean;
  city: string;
  state: string;
  country: string;
  organization_id: string;
  organization: ApolloOrganizationRecord;
}

export interface ApolloMatchRequestRecord {
  id: string;
  reveal_personal_emails?: boolean;
  reveal_phone_number?: boolean;
  run_waterfall_email?: string | null;
  run_waterfall_phone?: string | null;
}

export interface ApolloState {
  creditsUsed: number;
  creditLimit: number;
  searchCalls: number;
  matchCalls: number;
  orgEnrichCalls: number;
  matchRequests: ApolloMatchRequestRecord[];
  people: Map<string, ApolloPersonRecord>;
  organizations: Map<string, ApolloOrganizationRecord>;
}

export interface LlmScriptedReply {
  id: string;
  provider?: "surplus" | "openai" | "*";
  match?: string;
  model?: string;
  content: string;
  finishReason?: "stop" | "length";
  promptTokens?: number;
  completionTokens?: number;
  reasoningTokens?: number;
  cachedTokens?: number;
  cacheWriteTokens?: number;
  buyerCostMicro?: number;
  status?: number;
  errorBody?: Record<string, unknown>;
  retryAfterSec?: number;
  once?: boolean;
}

export interface LlmCallRecord {
  id: string;
  provider: "surplus" | "openai";
  model: string;
  promptTokens: number;
  completionTokens: number;
  reasoningTokens: number;
  cachedTokens: number;
  buyerCostMicro: number;
  finishReason: string;
  status: number;
  createdAtMs: number;
  path?: string;
  promptCacheKey?: string;
  systemPrompt?: string;
  userPrompt?: string;
  requestHash?: string;
}

export interface LlmState {
  scripted: LlmScriptedReply[];
  calls: LlmCallRecord[];
}

export interface MockScriptedResponse {
  id: string;
  service: string;
  pathPrefix?: string;
  match?: string;
  status?: number;
  body?: unknown;
  rawBody?: string;
  contentType?: string;
  once?: boolean;
}

export interface CapturedMockRequest {
  service: string;
  method: string;
  path: string;
  authorization: string | null;
  bodyText: string;
  bodyJson: unknown;
}

export interface TwilioVerificationRecord {
  sid: string;
  sends: Array<{ attempt_sid: string; channel: string; time: string }>;
  serviceSid: string;
  accountSid: string;
  to: string;
  channel: string;
  customFriendlyName?: string;
  code: string;
  status: "pending" | "approved" | "canceled" | "expired";
  attempts: number;
  maxAttempts: number;
  createdAtMs: number;
  expiresAtMs: number;
  updatedAtMs: number;
}

export interface TwilioVerifyState {
  accountSid?: string;
  authToken?: string;
  serviceSid?: string;
  rejectCustomFriendlyName: boolean;
  verifyTtlMs?: number;
  records: TwilioVerificationRecord[];
  bySid: Map<string, TwilioVerificationRecord>;
}

export interface WebhooksSinkState {
  alerts: Array<{ receivedAtMs: number; format: "slack" | "json"; body: Record<string, unknown> }>;
  opsHeartbeats: Array<{ receivedAtMs: number; method: string; path: string; query: string }>;
  backupHeartbeats: Array<{ receivedAtMs: number; method: string; path: string; query: string }>;
  attributions: Array<{ receivedAtMs: number; body: Record<string, unknown> }>;
}

export interface AgeAssuranceTwinState {
  attestations: Map<
    string,
    {
      tokenId: string;
      provider: string;
      method: string;
      subjectHash: string;
      ageBand: "under_13" | "minor_13_17" | "adult_18_plus";
      assuranceLevel: "high" | "medium";
      issuedAtMs: number;
      expiresAtMs: number;
      nonce: string;
      birthDateExact?: string;
      signature: string;
    }
  >;
  consumedNonces: Set<string>;
  rejectedBiometricPayloads: number;
}

export interface MockSessionState {
  sessionId: string;
  seed: number;
  startMs: number;
  seq: number;
  rng: Rng;
  socialAccounts: Map<string, SocialAccountState>;
  socialPosts: Map<string, SocialPostRecord>;
  socialMediaContainers: Map<string, SocialMediaContainerRecord>;
  socialDmChannels: Map<string, SocialDmChannelRecord>;
  socialDms: SocialDmRecord[];
  linkedinInvitations: Map<string, LinkedInInvitationRecord>;
  linkedinConnections: Map<string, LinkedInConnectionRecord>;
  linkedinInmailCredits: number;
  socialFollows: Map<string, SocialFollowRecord>;
  socialDmRequests: Map<string, SocialDmRequestRecord>;
  blooioLines: Map<string, BlooioLineState>;
  blooioMessages: Map<string, BlooioMessageRecord>;
  blooioIdempotency: Map<string, { bodyHash: string; receipt: Record<string, unknown> }>;
  blooioConversations: Map<string, BlooioConversationState>;
  twilioMessages: Array<Record<string, unknown>>;
  twilioCalls: Array<Record<string, unknown>>;
  twilioOptedOut: Set<string>;
  twilioVerify: TwilioVerifyState;
  emailDomains: Map<string, EmailDomainState>;
  emailMessages: Map<string, EmailMessageRecord>;
  emailIdempotency: Map<string, { bodyHash: string; response: Record<string, unknown> }>;
  adCampaigns: Map<string, AdCampaignState>;
  adConversions: Array<Record<string, unknown>>;
  s3Buckets: Map<string, Map<string, S3StoredObject>>;
  s3Multiparts: Map<string, S3MultipartUpload>;
  dubLinks: Map<string, DubLinkRecord>;
  dubBySlug: Map<string, string>;
  beaconEvents: BeaconEventRecord[];
  opsRecords: Map<string, OpsRecord>;
  opsIdempotency: Map<string, OpsIdempotencyEntry>;
  stripeBalanceCents: number;
  stripeTransfers: Map<string, StripeTransferRecord>;
  tremendousBalanceCents: number;
  rentahumanBounties: Map<string, RentAHumanBountyRecord>;
  gmailWeb: GmailWebState;
  apollo: ApolloState;
  llm: LlmState;
  wda: WdaState;
  webhooks: Map<string, WebhookSubscription>;
  scripts: MockScriptedResponse[];
  capturedRequests: CapturedMockRequest[];
  turnstileSites: Map<string, { hostname: string; singleUse?: boolean }>;
  turnstileUsedTokens: Set<string>;
  webhooksSink: WebhooksSinkState;
  workComms: WorkCommsState;
  corp: CorpTwinsState;
  ageAssurance: AgeAssuranceTwinState;
  livingWorld: LivingWorldEngine;
}

export interface CorpVideoAvatarTranscriptEntry {
  id: string;
  speaker: "avatar" | "participant";
  text: string;
  atMs: number;
}

export interface CorpVideoAvatarToolCallEntry {
  id: string;
  toolName: string;
  args: Record<string, unknown>;
  result: Record<string, unknown>;
  atMs: number;
}

export interface CorpVideoAvatarSessionRecord {
  id: string;
  provider: "livekit" | "simli" | "tavus" | "recall";
  purpose: "sales" | "sponsor_pitch" | "vc_pitch" | "support" | "investor_relations";
  counterpartyName: string;
  offeringMode: "none" | "reg_d_506b" | "reg_d_506c" | "reg_cf";
  priorSubstantiveRelationship: boolean;
  disclosed: boolean;
  disclosureText: string;
  recordingConsent: boolean;
  recordingActive: boolean;
  recordingStartedAtMs?: number;
  roomUrl: string;
  status: "active" | "ended";
  perMinuteCostCents: number;
  maxCallCostCents: number;
  accreditedVerified?: boolean;
  meteredMinutes: number;
  meteredCostCents: number;
  transcript: CorpVideoAvatarTranscriptEntry[];
  toolCalls: CorpVideoAvatarToolCallEntry[];
  createdAtMs: number;
  endedAtMs?: number;
}

export interface CorpSponsorshipCohortRecord {
  id: string;
  k: number;
  city: string;
  category: string;
  summary: string;
  tags: string[];
  validatedAtMs: number;
}

export interface CorpSponsorshipMessageRecord {
  id: string;
  from: "agent" | "sponsor";
  kind: "proposal" | "counter_offer" | "message" | "accept" | "reject";
  amountCents?: number;
  text: string;
  atMs: number;
}

export interface CorpSponsorshipProposalRecord {
  id: string;
  cohortId: string;
  sponsorName: string;
  eventName: string;
  deliverables: string[];
  initialAmountCents: number;
  currentAmountCents: number;
  negotiatedAmountCents: number;
  status: "proposed" | "countered" | "accepted" | "rejected" | "fulfilled" | "paid";
  escrowId?: string;
  escrowStatus: "unfunded" | "funded" | "released";
  escrowDepositedCents: number;
  proofVerified: boolean;
  proof?: {
    attendanceCount: number;
    mediaHashes: string[];
    receiptUrl?: string;
    submittedAtMs: number;
  };
  payoutTransferId?: string;
  payoutReleasedCents: number;
  refundCents?: number;
  messages: CorpSponsorshipMessageRecord[];
  createdAtMs: number;
  updatedAtMs: number;
}

export type CorpComputeTier =
  | "webgpu"
  | "byok_local"
  | "cloud_gpu_fiat"
  | "verified_bounty_fiat";

export interface CorpComputeBatchRecord {
  id: string;
  contributorId: string;
  tier: CorpComputeTier;
  modelName: string;
  workloadKind: string;
  tokensProcessed: number;
  expectedToplocHash: string;
  rewardCents: number;
  status: "queued" | "verified" | "rejected";
  toplocVerified: boolean;
  createdAtMs: number;
  verifiedAtMs?: number;
}

export interface CorpComputePayoutEntry {
  id: string;
  batchId: string;
  contributorId: string;
  tier: CorpComputeBatchRecord["tier"];
  amountCents: number;
  verifiedAtMs: number;
}

export interface CorpMissionCampaignRecord {
  id: string;
  title: string;
  city: string;
  kind: string;
  tier1_payout_cents: 0;
  tier2_d7_cents: number;
  tier3_d14_cents: number;
  tier4_d30_cents: number;
  microBoostCapCents: number;
  boostSpentCents: number;
  createdAtMs: number;
}

export interface CorpMissionProofRecord {
  id: string;
  campaignId: string;
  promoterId: string;
  phoneNumber: string;
  phoneLineType: "mobile" | "landline";
  qrCode: string;
  nonce: string;
  mediaHash: string;
  tier1_payout_cents: 0;
  tier2_d7_cents: number;
  tier3_d14_cents: number;
  tier4_d30_cents: number;
  currentTier: 1 | 2 | 3 | 4;
  vestedCents: number;
  status: "verified_t1" | "vested_t2" | "vested_t3" | "vested_t4";
  submittedAtMs: number;
  updatedAtMs: number;
}

export interface CorpMissionBoostRecord {
  id: string;
  campaignId: string;
  armId: string;
  amountCents: number;
  createdAtMs: number;
}

export interface CorpEvolutionClusterRecord {
  id: string;
  topic: string;
  k: number;
  summary: string;
  samples: string[];
  status: "accepted";
  createdAtMs: number;
}

export interface CorpEvolutionProposalRecord {
  id: string;
  clusterId?: string;
  title: string;
  diffSummary: string;
  changedPaths: string[];
  touchesProtectedPaths: string[];
  gates: {
    quint: boolean;
    dafny: boolean;
    sim: boolean;
    security: boolean;
    receiptHash?: string;
    recordedAtMs?: number;
  };
  humanSignoff?: {
    reviewer: string;
    approvedAtMs: number;
  };
  status: "open" | "gated" | "merged";
  canaryId?: string;
  createdAtMs: number;
  updatedAtMs: number;
}

export interface CorpEvolutionCanaryRecord {
  id: string;
  proposalId: string;
  stageIndex: number;
  trafficPct: number;
  status: "active" | "promoted" | "rolled_back";
  rollbackReason?: string;
  rollbackLatencyMs?: number;
  createdAtMs: number;
  updatedAtMs: number;
}

export interface CorpFlywheelKeyRecord {
  keyId: string;
  memberId: string;
  status: "active" | "shredded";
  createdAtMs: number;
  shreddedAtMs?: number;
}

export interface CorpFlywheelExportRecord {
  id: string;
  epsilon: number;
  includedRecordCount: number;
  excludedShreddedCount: number;
  minorRecordCount: 0;
  exportHash: string;
  createdAtMs: number;
}

export interface CorpIdempotencyEntry {
  bodyHash: string;
  status: number;
  body: Record<string, unknown>;
}

export interface CorpTreasuryAccountRecord {
  id: string;
  provider: "mercury_checking" | "mercury_treasury" | "stripe_connect_express";
  name: string;
  currency: "USD";
  balanceCents: number;
  routingNumber: string;
  accountMask: string;
  status: "active" | "frozen";
}

export interface CorpTreasuryTransferRecord {
  id: string;
  fromAccountId: string;
  recipientId: string;
  recipientKind: "contractor" | "member" | "vendor" | "sponsor";
  recipientCountry: string;
  rail: "stripe_connect_express" | "ach" | "mercury_treasury" | "intl_oss_stablecoin_opt_in";
  amountCents: number;
  currency: "USD";
  memo: string;
  status: "settled" | "pending" | "failed";
  createdAtMs: number;
}

export interface CorpTreasuryLedgerLine {
  account: string;
  debitCents: number;
  creditCents: number;
}

export interface CorpTreasuryLedgerEntry {
  id: string;
  memo: string;
  kind: "ownership_allocation" | "settlement" | "adjustment";
  patronShareCents: number;
  capitalShareCents: number;
  lines: CorpTreasuryLedgerLine[];
  createdAtMs: number;
}

export interface CorpAssemblyProposalRecord {
  id: string;
  title: string;
  description: string;
  status: "open" | "closed";
  votesByMember: Record<string, { choice: "yes" | "no" | "abstain"; weightBps: number; atMs: number }>;
  yesWeightBps: number;
  noWeightBps: number;
  abstainWeightBps: number;
  createdAtMs: number;
}

export interface CorpRule152OfferingRecord {
  id: string;
  offeringType: "reg_d_506b" | "reg_d_506c" | "reg_cf" | "reg_a";
  title: string;
  targetCents: number;
  status: "active" | "closed";
  openedAtMs: number;
  closedAtMs?: number;
}

export interface CorpTaxW9Record {
  recipientId: string;
  legalName: string;
  tinLast4: string;
  isUsPerson: boolean;
  entityType: "individual" | "llc" | "corp";
  submittedAtMs: number;
}

export interface CorpDemandAdmissionRecord {
  id: string;
  slotKey: string;
  category: string;
  expectedUtility: number;
  bidBlindVerified: true;
  status: "admitted" | "filled";
  createdAtMs: number;
}

export interface CorpDemandFillRecord {
  id: string;
  admissionId: string;
  sponsorId: string;
  memberId: string;
  outcome: "commercial_filled" | "holdout_organic";
  holdoutBucket: number;
  simulatedUtility: number;
  bidCents: number;
  commercialBilledCents: number;
  createdAtMs: number;
}

export interface CorpDemandOutcomeRecord {
  id: string;
  fillId: string;
  sponsorId: string;
  simulatedUtility: number;
  actualUtility: number;
  satisfactionRate: number;
  disputed: boolean;
  recordedAtMs: number;
}

export interface CorpDemandSponsorHealth {
  sponsorId: string;
  totalOutcomes: number;
  satisfactionSum: number;
  disputeCount: number;
  rollingSatisfactionRate: number;
  rollingDisputeRate: number;
  quarantined: boolean;
  quarantineReason?: string;
  quarantinedAtMs?: number;
}

export type CorpMessagingChannel = "sms" | "rcs" | "whatsapp" | "telegram";

export interface CorpChannelMessageRecord {
  id: string;
  to: string;
  requestedChannel: CorpMessagingChannel;
  deliveredChannel: CorpMessagingChannel;
  fallbackChain: CorpMessagingChannel[];
  attemptedChannels: Array<{ channel: CorpMessagingChannel; ok: boolean; errorCode?: string | number }>;
  body: string;
  templateName?: string;
  richCard?: Record<string, unknown>;
  status: "queued" | "sent" | "delivered" | "read" | "failed";
  createdAtMs: number;
  updatedAtMs: number;
}

export interface CorpGpuJobRecord {
  id: string;
  provider: "runpod" | "lambda" | "hetzner";
  endpointId: string;
  kind: "inference" | "training";
  gpuType: string;
  billingRail: "fiat_usd";
  modelName: string;
  status: "IN_QUEUE" | "IN_PROGRESS" | "COMPLETED" | "CANCELLED" | "FAILED";
  polls: number;
  estimatedCostCents: number;
  output?: Record<string, unknown>;
  createdAtMs: number;
  updatedAtMs: number;
}

export interface CorpGithubCheckRunRecord {
  id: string;
  repo: string;
  headSha: string;
  name: string;
  status: "queued" | "in_progress" | "completed";
  conclusion?: "success" | "failure" | "neutral" | "cancelled";
  createdAtMs: number;
  updatedAtMs: number;
}

export interface CorpGithubPullRequestRecord {
  id: string;
  number: number;
  repo: string;
  title: string;
  headSha: string;
  baseBranch: string;
  changedPaths: string[];
  protectedPaths: string[];
  state: "open" | "merged" | "closed";
  reviews: Array<{ reviewer: string; state: "APPROVED" | "CHANGES_REQUESTED" | "COMMENTED"; atMs: number }>;
  mergedAtMs?: number;
  createdAtMs: number;
  updatedAtMs: number;
}

export interface CorpGithubDeploymentRecord {
  id: string;
  repo: string;
  ref: string;
  environment: string;
  trafficPct: number;
  state: "pending" | "in_progress" | "success" | "failure" | "inactive";
  statuses: Array<{ state: string; trafficPct: number; description: string; atMs: number }>;
  createdAtMs: number;
  updatedAtMs: number;
}

export interface CorpTwinsState {
  idempotency: Map<string, CorpIdempotencyEntry>;
  videoAvatar: {
    sessions: Map<string, CorpVideoAvatarSessionRecord>;
    totalMeteredCostCents: number;
    rejectedAttempts: Array<{ code: string; reason: string; atMs: number }>;
  };
  sponsorship: {
    cohorts: Map<string, CorpSponsorshipCohortRecord>;
    proposals: Map<string, CorpSponsorshipProposalRecord>;
    totalEscrowDepositedCents: number;
    totalEscrowReleasedCents: number;
  };
  computePool: {
    batches: Map<string, CorpComputeBatchRecord>;
    payoutLedger: CorpComputePayoutEntry[];
    totalPaidCents: number;
    rejectedAttempts: Array<{ code: string; reason: string; atMs: number }>;
  };
  missions: {
    campaigns: Map<string, CorpMissionCampaignRecord>;
    proofs: Map<string, CorpMissionProofRecord>;
    boosts: CorpMissionBoostRecord[];
    seenQrCodes: Set<string>;
    seenNonces: Set<string>;
    seenMediaHashes: Set<string>;
    dailyBoostCapCents: number;
    dailyBoostSpentCents: number;
    boostDayKey: number;
    totalBoostSpentCents: number;
    unknownCampaignBoostSpentCents: Map<string, number>;
  };
  evolution: {
    clusters: Map<string, CorpEvolutionClusterRecord>;
    proposals: Map<string, CorpEvolutionProposalRecord>;
    canaries: Map<string, CorpEvolutionCanaryRecord>;
    flywheelKeys: Map<string, CorpFlywheelKeyRecord>;
    flywheelExports: CorpFlywheelExportRecord[];
    blockedAttempts: Array<{ code: string; reason: string; atMs: number }>;
  };
  treasury: {
    accounts: Map<string, CorpTreasuryAccountRecord>;
    transfers: Map<string, CorpTreasuryTransferRecord>;
    ledgerEntries: CorpTreasuryLedgerEntry[];
    patronPoolBalanceCents: number;
    capitalPoolBalanceCents: number;
    assemblyProposals: Map<string, CorpAssemblyProposalRecord>;
    offerings: Map<string, CorpRule152OfferingRecord>;
    lastOfferingClosedAtMs?: number;
    w9ByRecipient: Map<string, CorpTaxW9Record>;
    annualPayoutsByRecipient: Map<string, number>;
    rejectedAttempts: Array<{ code: string; reason: string; atMs: number }>;
  };
  demandExchange: {
    admissions: Map<string, CorpDemandAdmissionRecord>;
    fills: Map<string, CorpDemandFillRecord>;
    outcomes: CorpDemandOutcomeRecord[];
    sponsorHealth: Map<string, CorpDemandSponsorHealth>;
    rejectedAttempts: Array<{ code: string; reason: string; atMs: number }>;
  };
  channels: {
    messages: Map<string, CorpChannelMessageRecord>;
    optedOutRecipients: Set<string>;
    whatsappWindowByRecipient: Map<string, number>;
    rejectedAttempts: Array<{ code: string; reason: string; atMs: number }>;
  };
  gpuGithub: {
    gpuJobs: Map<string, CorpGpuJobRecord>;
    pullRequests: Map<string, CorpGithubPullRequestRecord>;
    nextPrNumberByRepo: Map<string, number>;
    checkRuns: Map<string, CorpGithubCheckRunRecord>;
    deployments: Map<string, CorpGithubDeploymentRecord>;
    rejectedAttempts: Array<{ code: string; reason: string; atMs: number }>;
  };
}

export interface WorkCommsEmailReply {
  id: string;
  from: string;
  subject: string;
  text: string;
  kind: "reply" | "ooo" | "stop" | "minor";
  headers?: Record<string, string>;
  receivedAtMs: number;
}

export interface WorkCommsEmailRecord {
  id: string;
  to: string[];
  cc: string[];
  from: string;
  subject: string;
  text?: string;
  html?: string;
  oppId?: string;
  app?: string;
  idempotencyKey?: string;
  status: "sent" | "bounced" | "soft_bounced";
  bounceType?: "hard" | "soft";
  createdAtMs: number;
  bouncedAtMs?: number;
  bounceReason?: string;
  replies?: WorkCommsEmailReply[];
}

export interface WorkCommsMeetingRecord {
  id: string;
  title: string;
  oppId?: string;
  app?: string;
  startAtMs: number;
  durationMinutes: number;
  participants: string[];
  rsvps?: Record<string, "accepted" | "declined" | "tentative">;
  timezone?: string;
  joinUrl: string;
  hostUrl: string;
  status: "scheduled" | "rescheduled" | "cancelled";
  idempotencyKey?: string;
  createdAtMs: number;
  updatedAtMs: number;
}

export interface DailyRoomRecord {
  id: string;
  name: string;
  privacy: "public" | "private";
  url: string;
  createdAtMs: number;
  updatedAtMs: number;
  config: Record<string, unknown>;
}

export interface WorkCommsState {
  emails: WorkCommsEmailRecord[];
  emailsById: Map<string, WorkCommsEmailRecord>;
  emailsByIdempotency: Map<string, WorkCommsEmailRecord>;
  bouncedRecipients: Set<string>;
  meetings: Map<string, WorkCommsMeetingRecord>;
  meetingsByIdempotency: Map<string, WorkCommsMeetingRecord>;
  dailyRooms: Map<string, DailyRoomRecord>;
}

export const DEFAULT_MOCK_EPOCH_MS = Date.UTC(2026, 10, 1, 14, 0, 0);

function createDefaultGmailWebState(): GmailWebState {
  return {
    accountsBySlot: {
      "0": "personal@example.test",
      "1": "operator@example.test",
      "2": "team@example.test",
      "3": "sandbox@example.test",
    },
    googleOneSlots: ["1"],
    collapseRecipients: false,
    showPreexistingDraft: true,
    fault: "none",
    sent: [],
    rows: [],
  };
}

function createDefaultWdaState(): WdaState {
  return {
    osVersion: "18.4",
    batteryLevel: 0.78,
    sessions: new Map(),
    actions: [],
    closedSessions: 0,
  };
}

function createDefaultApolloState(): ApolloState {
  return {
    creditsUsed: 0,
    creditLimit: 5000,
    searchCalls: 0,
    matchCalls: 0,
    orgEnrichCalls: 0,
    matchRequests: [],
    people: new Map(),
    organizations: new Map(),
  };
}

function createDefaultLlmState(): LlmState {
  return {
    scripted: [],
    calls: [],
  };
}

export function createSessionState(
  sessionId: string,
  seed: number,
  startMs: number,
  livingWorldDefaults?: LivingWorldEngineOptions,
): MockSessionState {
  const safeSeed = Number.isFinite(seed) ? Math.floor(seed) : 1;
  const safeStartMs = Number.isFinite(startMs) ? startMs : DEFAULT_MOCK_EPOCH_MS;
  const rng = new Rng(hash32("mock-session", sessionId, safeSeed));
  const blooioLines = new Map<string, BlooioLineState>();
  blooioLines.set("+14155550100", {
    phoneNumber: "+14155550100",
    isActive: true,
    suspended: false,
    status: "active",
    planKind: "dedicated",
    dailyOutboundCount: 0,
    dailyNewConversations: 0,
  });
  return {
    sessionId,
    seed: safeSeed,
    startMs: safeStartMs,
    seq: 0,
    rng,
    socialAccounts: new Map(),
    socialPosts: new Map(),
    socialMediaContainers: new Map(),
    socialDmChannels: new Map(),
    socialDms: [],
    linkedinInvitations: new Map(),
    linkedinConnections: new Map(),
    linkedinInmailCredits: 50,
    socialFollows: new Map(),
    socialDmRequests: new Map(),
    blooioLines,
    blooioMessages: new Map(),
    blooioIdempotency: new Map(),
    blooioConversations: new Map(),
    twilioMessages: [],
    twilioCalls: [],
    twilioOptedOut: new Set(),
    twilioVerify: {
      rejectCustomFriendlyName: false,
      records: [],
      bySid: new Map(),
    },
    emailDomains: new Map(),
    emailMessages: new Map(),
    emailIdempotency: new Map(),
    adCampaigns: new Map(),
    adConversions: [],
    s3Buckets: new Map(),
    s3Multiparts: new Map(),
    dubLinks: new Map(),
    dubBySlug: new Map(),
    beaconEvents: [],
    opsRecords: new Map(),
    opsIdempotency: new Map(),
    stripeBalanceCents: 2_500_000,
    stripeTransfers: new Map(),
    tremendousBalanceCents: 500_000,
    rentahumanBounties: new Map(),
    gmailWeb: createDefaultGmailWebState(),
    apollo: createDefaultApolloState(),
    llm: createDefaultLlmState(),
    wda: createDefaultWdaState(),
    webhooks: new Map(),
    scripts: [],
    capturedRequests: [],
    turnstileSites: new Map(),
    turnstileUsedTokens: new Set(),
    webhooksSink: {
      alerts: [],
      opsHeartbeats: [],
      backupHeartbeats: [],
      attributions: [],
    },
    workComms: {
      emails: [],
      emailsById: new Map(),
      emailsByIdempotency: new Map(),
      bouncedRecipients: new Set(),
      meetings: new Map(),
      meetingsByIdempotency: new Map(),
      dailyRooms: new Map(),
    },
    corp: {
      idempotency: new Map(),
      videoAvatar: {
        sessions: new Map(),
        totalMeteredCostCents: 0,
        rejectedAttempts: [],
      },
      sponsorship: {
        cohorts: new Map(),
        proposals: new Map(),
        totalEscrowDepositedCents: 0,
        totalEscrowReleasedCents: 0,
      },
      computePool: {
        batches: new Map(),
        payoutLedger: [],
        totalPaidCents: 0,
        rejectedAttempts: [],
      },
      missions: {
        campaigns: new Map(),
        proofs: new Map(),
        boosts: [],
        seenQrCodes: new Set(),
        seenNonces: new Set(),
        seenMediaHashes: new Set(),
        dailyBoostCapCents: 25_000,
        dailyBoostSpentCents: 0,
        boostDayKey: Math.floor(startMs / 86_400_000),
        totalBoostSpentCents: 0,
        unknownCampaignBoostSpentCents: new Map(),
      },
      evolution: {
        clusters: new Map(),
        proposals: new Map(),
        canaries: new Map(),
        flywheelKeys: new Map(),
        flywheelExports: [],
        blockedAttempts: [],
      },
      treasury: {
        accounts: new Map<string, CorpTreasuryAccountRecord>([
          [
            "acct_mercury_ops",
            {
              id: "acct_mercury_ops",
              provider: "mercury_checking",
              name: "Mercury Operating Checking",
              currency: "USD",
              balanceCents: 10_000_000,
              routingNumber: "021000021",
              accountMask: "4821",
              status: "active",
            },
          ],
          [
            "acct_mercury_treasury",
            {
              id: "acct_mercury_treasury",
              provider: "mercury_treasury",
              name: "Mercury Treasury T-Bill Reserve",
              currency: "USD",
              balanceCents: 25_000_000,
              routingNumber: "021000021",
              accountMask: "9012",
              status: "active",
            },
          ],
          [
            "acct_stripe_connect",
            {
              id: "acct_stripe_connect",
              provider: "stripe_connect_express",
              name: "Stripe Connect Express Settlement",
              currency: "USD",
              balanceCents: 5_000_000,
              routingNumber: "026073150",
              accountMask: "7740",
              status: "active",
            },
          ],
        ]),
        transfers: new Map(),
        ledgerEntries: [],
        patronPoolBalanceCents: 0,
        capitalPoolBalanceCents: 0,
        assemblyProposals: new Map(),
        offerings: new Map(),
        w9ByRecipient: new Map(),
        annualPayoutsByRecipient: new Map(),
        rejectedAttempts: [],
      },
      demandExchange: {
        admissions: new Map(),
        fills: new Map(),
        outcomes: [],
        sponsorHealth: new Map(),
        rejectedAttempts: [],
      },
      channels: {
        messages: new Map(),
        optedOutRecipients: new Set(),
        whatsappWindowByRecipient: new Map(),
        rejectedAttempts: [],
      },
      gpuGithub: {
        gpuJobs: new Map(),
        pullRequests: new Map(),
        nextPrNumberByRepo: new Map(),
        checkRuns: new Map(),
        deployments: new Map(),
        rejectedAttempts: [],
      },
    },
    ageAssurance: {
      attestations: new Map(),
      consumedNonces: new Set(),
      rejectedBiometricPayloads: 0,
    },
    livingWorld: createLivingWorldEngine({
      seed: safeSeed,
      startMs: safeStartMs,
      enabled: false,
      ...(livingWorldDefaults ?? {}),
    }),
  };
}

export class MockClockAdapter implements Clock {
  private sim: SimClock;
  private external?: Clock;

  constructor(startMs = DEFAULT_MOCK_EPOCH_MS, external?: Clock) {
    this.sim = new SimClock(Number.isFinite(startMs) ? startMs : DEFAULT_MOCK_EPOCH_MS);
    this.external = external;
  }

  now(): number {
    return this.external ? this.external.now() : this.sim.now();
  }

  set(ms: number): void {
    this.external = undefined;
    if (ms < this.sim.now()) {
      this.sim = new SimClock(ms);
    } else {
      this.sim.set(ms);
    }
  }

  advance(ms: number): void {
    if (this.external) {
      this.sim = new SimClock(this.external.now());
      this.external = undefined;
    }
    this.sim.advance(ms);
  }

  iso(): string {
    return new Date(this.now()).toISOString();
  }

  unixSec(): number {
    return Math.floor(this.now() / 1000);
  }
}

export class MockStateRegistry {
  readonly clock: MockClockAdapter;
  readonly s3Dir?: string;
  private defaultSeed: number;
  private readonly livingWorldDefaults?: LivingWorldEngineOptions;
  private readonly sessions = new Map<string, MockSessionState>();

  constructor(
    opts: {
      seed?: number;
      startMs?: number;
      clock?: Clock;
      s3Dir?: string;
      livingWorld?: LivingWorldEngineOptions;
    } = {},
  ) {
    this.defaultSeed = opts.seed !== undefined && Number.isFinite(opts.seed) ? Math.floor(opts.seed) : 1;
    const rawStartMs = opts.clock ? opts.clock.now() : (opts.startMs ?? DEFAULT_MOCK_EPOCH_MS);
    const startMs = Number.isFinite(rawStartMs) ? rawStartMs : DEFAULT_MOCK_EPOCH_MS;
    this.clock = new MockClockAdapter(startMs, opts.clock);
    this.s3Dir = opts.s3Dir;
    this.livingWorldDefaults = opts.livingWorld;
  }

  session(sessionId?: string | null): MockSessionState {
    const id = sessionId?.trim() || "default";
    let state = this.sessions.get(id);
    if (!state) {
      state = createSessionState(id, this.defaultSeed, this.clock.now(), this.livingWorldDefaults);
      this.sessions.set(id, state);
    }
    return state;
  }

  listSessions(): string[] {
    if (!this.sessions.has("default") && this.sessions.size === 0) {
      this.session("default");
    }
    return [...this.sessions.keys()].sort();
  }

  nextId(state: MockSessionState, prefix: string): string {
    state.seq += 1;
    return `${prefix}_${state.seed}_${state.seq.toString(36).padStart(6, "0")}`;
  }

  forkRng(state: MockSessionState, ...parts: Array<string | number>): Rng {
    return new Rng(hash32("mock", state.sessionId, state.seed, ...parts));
  }

  reset(opts: { seed?: number; startMs?: number; sessionId?: string } = {}): MockSessionState {
    if (opts.seed !== undefined && Number.isFinite(opts.seed)) {
      this.defaultSeed = Math.floor(opts.seed);
    }
    if (opts.startMs !== undefined && Number.isFinite(opts.startMs)) {
      this.clock.set(opts.startMs);
    }
    if (opts.sessionId) {
      const fresh = createSessionState(opts.sessionId, this.defaultSeed, this.clock.now(), this.livingWorldDefaults);
      this.sessions.set(opts.sessionId, fresh);
      return fresh;
    }
    this.sessions.clear();
    const fresh = createSessionState("default", this.defaultSeed, this.clock.now(), this.livingWorldDefaults);
    this.sessions.set("default", fresh);
    return fresh;
  }
}
