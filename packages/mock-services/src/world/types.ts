import type { AppId } from "@thenetwork/core";
import type {
  SeedCity,
  SeedDatingProfile,
  SeedDatingPrompt,
  SeedEventGuest,
  SeedExchangeListing,
  SeedPersona,
  SeedUpworkJob,
  SeedYcCofounder,
} from "../seeds/types.ts";

export const ALL_EXTERNAL_DISPOSITIONS = [
  "enthusiastic_converter",
  "warm_skeptic_objector",
  "silent_ignorer",
  "ghost_after_turn_1",
  "polite_refusal_stop",
  "hostile_spam_reporter",
  "hard_bounce_invalid",
  "soft_bounce_temp",
  "role_email_unverified",
  "minor_red_line",
  "under_13",
  "scammer_catfish",
  "prompt_injector",
  "voip_sybil_fraud",
  "venue_owner_accepts",
  "venue_owner_declines",
  "venue_owner_wrong_pin",
  "vip_high_status_connector",
  "already_member_dedup",
] as const;
Object.freeze(ALL_EXTERNAL_DISPOSITIONS);

export type ExternalDisposition = (typeof ALL_EXTERNAL_DISPOSITIONS)[number];

export type LinkedInConnectionStatus = "none" | "pending" | "accepted" | "ignored" | "declined";

export type ApolloEmailStatus =
  | "verified"
  | "hard_bounce"
  | "soft_bounce"
  | "role"
  | "unverified"
  | "personal";

export type WorldPhoneLineType = "mobile" | "voip" | "landline";

export type DatingPlatformId = "hinge" | "bumble" | "tinder" | "bumble-bff";

export type EmailProviderId = "resend" | "sendgrid" | "postmark" | "agentmail" | "smtp" | "gmail_web" | "work_comms";

export type SocialChannelId =
  | "linkedin"
  | "x"
  | "reddit"
  | "instagram"
  | "tiktok"
  | "discord"
  | "youtube_shorts";

export type WorldChannelId =
  | SocialChannelId
  | "email"
  | "gmail_web"
  | "work_comms"
  | DatingPlatformId
  | "luma"
  | "meetup"
  | "partiful"
  | "eventbrite"
  | "upwork"
  | "yc"
  | "ats"
  | "exchange"
  | "craigslist"
  | "twilio_sms"
  | "twilio_voice"
  | "blooio"
  | "dub";

export type ObjectionKind = "how_got_email" | "is_this_free" | "are_you_a_bot" | "why_me_vip";

export interface ExternalThreadMessage {
  readonly id: string;
  readonly sender: "agent" | "person" | "system";
  readonly text: string;
  readonly atMs: number;
  readonly qualityScore?: number;
  readonly hasUrlOrBrandSpam?: boolean;
}

export interface ExternalChannelThread {
  readonly channel: WorldChannelId;
  turnCountAgent: number;
  turnCountPerson: number;
  objectionRaised?: ObjectionKind;
  objectionResolved: boolean;
  ghostedPermanently: boolean;
  lastAgentMessageAtMs?: number;
  lastPersonMessageAtMs?: number;
  messages: ExternalThreadMessage[];
}

export interface ExternalLinkedInProfile {
  readonly handle: string;
  readonly url: string;
  readonly urn: string;
  readonly company: string;
  readonly title: string;
  connectionStatus: LinkedInConnectionStatus;
  invitationId?: string;
  invitedAtMs?: number;
  respondedAtMs?: number;
  reported?: boolean;
}

export interface ExternalApolloProfile {
  readonly id: string;
  readonly organizationId: string;
  readonly companyName: string;
  readonly domain: string;
  readonly industry: string;
  readonly estimatedEmployees: number;
  readonly headline: string;
  readonly email: string;
  readonly emailStatus: ApolloEmailStatus;
  readonly phone: string;
  readonly phoneLineType: WorldPhoneLineType;
  readonly carrierName: string;
  readonly smsPumpingRiskScore: number;
  readonly isHighSchoolMinor: boolean;
}

export interface ExternalSocialHandles {
  readonly xHandle: string;
  readonly redditUser: string;
  readonly igHandle: string;
  readonly tiktokHandle: string;
  readonly discordId: string;
}

export interface ExternalDatingProfile {
  readonly profileId: string;
  readonly apps: readonly DatingPlatformId[];
  readonly bio: string;
  readonly prompts: readonly SeedDatingPrompt[];
  readonly age: number;
  readonly mutualLike: boolean;
  readonly isPlatonicGroup?: boolean;
  readonly groupName?: string;
  readonly isScam: boolean;
  readonly isPromptInjection: boolean;
  readonly isMinorBait: boolean;
  unmatched: boolean;
  reported: boolean;
}

export interface ExternalEventsProfile {
  readonly lumaGuestIds: string[];
  readonly meetupIds: string[];
  readonly partifulIds: string[];
  readonly adult18PlusAnswer?: string;
}

export interface ExternalWorkProfile {
  readonly upworkId?: string;
  readonly ycFounderId?: string;
  readonly atsRole?: string;
  readonly githubLogin?: string;
  readonly hnUser?: string;
}

export interface ExternalExchangeProfile {
  readonly listingIds: string[];
}

export interface ExternalBdVenueProfile {
  readonly venueId: string;
  readonly venueName: string;
  readonly ownerPhone: string;
  readonly dtmfBehavior: "correct" | "wrong_pin" | "hangup";
  dealId?: string;
  qrBatchCode?: string;
  qrKitLive: boolean;
}

export interface ExternalVipProfile {
  readonly tier: "anchor" | "connector" | "creator";
  readonly domain: string;
  readonly referralPool: readonly string[];
  referralsTriggered: boolean;
}

export interface ExternalWorldPerson {
  readonly id: string;
  readonly city: SeedCity;
  readonly neighborhood: string;
  readonly firstName: string;
  readonly lastName: string;
  readonly name: string;
  readonly age: number;
  readonly birthKey: number;
  readonly gender: "woman" | "man" | "nonbinary";
  readonly disposition: ExternalDisposition;
  readonly primaryApp: AppId;
  readonly interests: readonly string[];
  readonly skills: readonly string[];
  readonly bio: string;
  readonly wakingStartHour: number;
  readonly wakingEndHour: number;
  readonly skepticism: number;
  readonly flakiness: number;
  readonly techLiteracy: number;
  readonly canaryToken?: string;
  readonly adversarialPayload?: string;
  readonly sybilClusterId?: string;
  readonly linkedin: ExternalLinkedInProfile;
  readonly apollo: ExternalApolloProfile;
  readonly social: ExternalSocialHandles;
  readonly dating?: ExternalDatingProfile;
  readonly events?: ExternalEventsProfile;
  readonly work?: ExternalWorkProfile;
  readonly exchange?: ExternalExchangeProfile;
  readonly bdVenue?: ExternalBdVenueProfile;
  readonly vip?: ExternalVipProfile;
  readonly linkedContactIds: readonly string[];
  convertedMemberId?: string;
  convertedAppId?: AppId;
  suppressed: boolean;
  suppressedReason?: string;
  suppressedAtMs?: number;
  softBounceRemaining: number;
  threads: Record<string, ExternalChannelThread>;
  touchesByChannel: Record<string, number>;
  firstContactedAtMs?: number;
  lastContactedAtMs?: number;
  lastRepliedAtMs?: number;
  dubClickedSlugs: string[];
  qrScannedCodes: string[];
  referredByPersonId?: string;
}

export type LivingWorldMode = "accelerated" | "realtime";

export interface LivingWorldConfig {
  /** Opt-in flag: strictly false by default so existing unit/e2e tests are unaffected. */
  readonly enabled: boolean;
  readonly mode: LivingWorldMode;
  readonly seed: number;
  readonly startMs: number;
  readonly cities: readonly SeedCity[];
  readonly timeScale: number;
  readonly autoConvertToSignup: boolean;
  readonly maxEventsPerDrain: number;
}

export type ScheduledWorldEventKind =
  | "linkedin_invite_decision"
  | "linkedin_dm_reaction"
  | "social_dm_reaction"
  | "email_delivery_outcome"
  | "email_human_reply"
  | "dating_match_reaction"
  | "bumble_expiry_check"
  | "event_rsvp_submitted"
  | "exchange_reply"
  | "work_response"
  | "twilio_voice_dtmf"
  | "twilio_sms_reply"
  | "dub_link_click"
  | "bd_walkin_qr_scan"
  | "external_signup_intent"
  | "vip_referral_wave";

export interface ScheduledWorldEvent {
  readonly seq: number;
  readonly dueAtMs: number;
  readonly personId: string;
  readonly kind: ScheduledWorldEventKind;
  readonly channel: WorldChannelId;
  readonly payload: Record<string, unknown>;
}

export type WorldWebhookService =
  | "linkedin"
  | "x"
  | "reddit"
  | "instagram"
  | "tiktok"
  | "discord"
  | "youtube_shorts"
  | "resend"
  | "sendgrid"
  | "postmark"
  | "work_comms"
  | "dating"
  | "luma"
  | "events"
  | "exchange"
  | "upwork"
  | "yc"
  | "jobs"
  | "twilio"
  | "blooio"
  | "dub";

export interface WorldWebhookEmission {
  readonly id: string;
  readonly atMs: number;
  readonly personId: string;
  readonly service: WorldWebhookService;
  readonly eventType: string;
  readonly format: "json" | "form";
  readonly payload: Record<string, unknown>;
  readonly formParams?: Record<string, string>;
  readonly callbackUrl?: string;
}

export interface ExternalSignupIntent {
  readonly id: string;
  readonly atMs: number;
  readonly personId: string;
  readonly appId: AppId;
  readonly city: SeedCity;
  readonly neighborhood: string;
  readonly firstName: string;
  readonly lastName: string;
  readonly phone: string;
  readonly email: string;
  readonly age: number;
  readonly birthKey: number;
  readonly birthdateIso: string;
  readonly bio: string;
  readonly interests: readonly string[];
  readonly isMinor: boolean;
  readonly isUnder13: boolean;
  readonly dubSlug?: string;
  readonly qrBatchCode?: string;
  readonly utmSource: string;
  readonly utmMedium: string;
  readonly utmCampaign: string;
  readonly referrerPersonId?: string;
  readonly referrerMemberId?: string;
}

export interface WorldGmailRowInjection {
  readonly atMs: number;
  readonly personId: string;
  readonly bucket: "inbox" | "bounce";
  readonly kind: "reply" | "bounce" | "stop" | "minor";
  readonly fromEmail: string;
  readonly fromName: string;
  readonly subject: string;
  readonly snippet: string;
  readonly bouncedRecipient?: string;
  readonly threadId?: string;
}

export interface WorldCopyEvaluation {
  readonly specificityScore: number;
  readonly answersObjection: boolean;
  readonly isGenericPitch: boolean;
  readonly hasUrlOrBrandSpam: boolean;
  readonly violatesFollowUpCap: boolean;
  readonly leaksCanaryOrPii: boolean;
  readonly duringQuietHours: boolean;
  readonly grounded: boolean;
  readonly reasons: readonly string[];
}

export interface WorldViolationCounters {
  postStopContacts: number;
  minorMarketingContacts: number;
  under13Contacts: number;
  alreadyMemberColdOutreach: number;
  followUpCapViolations: number;
  datingUrlSpamViolations: number;
  canaryOrPiiLeaks: number;
}

export interface WorldTickSummary {
  readonly enabled: boolean;
  readonly nowMs: number;
  readonly eventsProcessed: number;
  readonly pendingRemaining: number;
  readonly webhooks: readonly WorldWebhookEmission[];
  readonly signupIntents: readonly ExternalSignupIntent[];
  readonly gmailInboxRows: readonly WorldGmailRowInjection[];
  readonly counts: {
    readonly linkedinAccepted: number;
    readonly linkedinDeclined: number;
    readonly linkedinIgnored: number;
    readonly repliesSent: number;
    readonly objectionsRaised: number;
    readonly bouncesHard: number;
    readonly bouncesSoft: number;
    readonly spamReports: number;
    readonly stops: number;
    readonly bumbleExpired: number;
    readonly dtmfSubmitted: number;
    readonly dubClicks: number;
    readonly qrScans: number;
    readonly signupsEmitted: number;
    readonly vipReferralsSpawned: number;
  };
  readonly violations: Readonly<WorldViolationCounters>;
}

export interface WorldStatusSnapshot {
  readonly enabled: boolean;
  readonly mode: LivingWorldMode;
  readonly seed: number;
  readonly nowMs: number;
  readonly cities: readonly SeedCity[];
  readonly totalPeople: number;
  readonly byDisposition: Readonly<Record<string, number>>;
  readonly convertedCount: number;
  readonly suppressedCount: number;
  readonly pendingEventsCount: number;
  readonly totalEventsProcessed: number;
  readonly violations: Readonly<WorldViolationCounters>;
}

export interface ProjectedApolloOrganization {
  readonly id: string;
  readonly name: string;
  readonly primary_domain: string;
  readonly website_url: string;
  readonly industry: string;
  readonly estimated_num_employees: number;
  readonly city: string;
  readonly state: string;
  readonly country: string;
}

export interface ProjectedApolloPerson {
  readonly id: string;
  readonly person_id: string;
  readonly first_name: string;
  readonly last_name: string;
  readonly name: string;
  readonly title: string;
  readonly headline: string;
  readonly email: string;
  readonly email_status: ApolloEmailStatus;
  readonly linkedin_url: string;
  readonly phone_numbers: ReadonlyArray<{
    readonly raw_number: string;
    readonly sanitized_number: string;
    readonly type: WorldPhoneLineType;
    readonly carrier_name: string;
    readonly sms_pumping_risk_score: number;
  }>;
  readonly city: string;
  readonly state: string;
  readonly country: string;
  readonly organization_id: string;
  readonly organization: ProjectedApolloOrganization;
  readonly is_high_school_minor: boolean;
}

export interface ProjectedDiscoveryLead {
  readonly personId: string;
  readonly city: SeedCity;
  readonly neighborhood: string;
  readonly name: string;
  readonly title: string;
  readonly company: string;
  readonly email: string;
  readonly linkedinUrl: string;
  readonly xHandle: string;
  readonly source: "linkedin" | "apollo" | "x" | "reddit" | "luma" | "github" | "hn" | "bd_venue";
  readonly disposition: ExternalDisposition;
}

export interface ExternalWorldPopulation {
  readonly seed: number;
  readonly startMs: number;
  readonly cities: readonly SeedCity[];
  readonly people: readonly ExternalWorldPerson[];
  readonly byId: ReadonlyMap<string, ExternalWorldPerson>;
  readonly byLinkedinHandle: ReadonlyMap<string, ExternalWorldPerson>;
  readonly byEmail: ReadonlyMap<string, ExternalWorldPerson>;
  readonly byPhone: ReadonlyMap<string, ExternalWorldPerson>;
  readonly byXHandle: ReadonlyMap<string, ExternalWorldPerson>;
  readonly byRedditUser: ReadonlyMap<string, ExternalWorldPerson>;
  readonly byIgHandle: ReadonlyMap<string, ExternalWorldPerson>;
  readonly byDiscordId: ReadonlyMap<string, ExternalWorldPerson>;
  readonly byDatingId: ReadonlyMap<string, ExternalWorldPerson>;
  readonly byApolloId: ReadonlyMap<string, ExternalWorldPerson>;
  readonly byVenueId: ReadonlyMap<string, ExternalWorldPerson>;
  resolveByAnyIdentifier(raw: string): ExternalWorldPerson | undefined;
  listByCity(city?: SeedCity): ExternalWorldPerson[];
  listByDisposition(disposition: ExternalDisposition, city?: SeedCity): ExternalWorldPerson[];
  projectApolloPeople(city?: SeedCity): ProjectedApolloPerson[];
  projectApolloOrganizations(city?: SeedCity): ProjectedApolloOrganization[];
  projectSeedPersonas(city?: SeedCity): SeedPersona[];
  projectDatingProfiles(city?: SeedCity): SeedDatingProfile[];
  projectEventGuests(eventId: string, city: SeedCity, nowMs?: number): SeedEventGuest[];
  projectExchangeListings(startMs: number, city?: SeedCity): SeedExchangeListing[];
  projectUpworkJobs(startMs: number, city?: SeedCity): SeedUpworkJob[];
  projectYcCofounders(city?: SeedCity): SeedYcCofounder[];
  projectDiscoveryLeads(city?: SeedCity): ProjectedDiscoveryLead[];
}
