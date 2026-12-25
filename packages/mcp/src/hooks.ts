import type { Accounts, AppInfo, BlockedDomain, DomainId, JoinError, JoinInput, Membership, MembershipState, OtpService, PeopleStore, SessionService } from "@thenetwork/platform";
import { canJoinApp, effectiveAgeAt, normalizePhone, resolveConsent, signupAccountView } from "@thenetwork/platform";
import type { PhotoAccessState } from "@thenetwork/platform/src/photo-relay.ts";
import type { McpAppId } from "./apps.ts";
import { connectorMembershipStatus, type MemberStatus } from "@thenetwork/core/rules/connectorTools";
import type { MinorNotice } from "@thenetwork/core/rules/textEnrollment";
import { canBeMatched } from "../../core/src/policy.ts";
import type { CloudGrantAuthority } from "@thenetwork/core/svc/network-delegation";
import type { ExchangeCategory, ExchangeMode, ExchangeSide } from "../../core/src/exchange.ts";
import type { ExternalRecFeedbackAction } from "../../core/src/externalRecs.ts";
import { getTagNode, isProtectedCulturalFacet, TAG_FACET_TO_SPEC, type StructuredTagRecord } from "../../core/src/tags/ontology.ts";
import type { MemberWorkModes } from "../../core/src/types.ts";
import type { Grant } from "./store.ts";
import { cookieValue } from "./util.ts";

export type PublicStatus = "not_joined" | "invited" | "onboarding" | "active" | "stopped" | "on_hold";

export interface SignedIn {
  e164: string;
  personId: string | null;
  browserBinding?: string;
  rotatedFromBrowserBinding?: string;
  setCookie?: string;
}

export interface BrowserSignup {
  consent: Pick<AppInfo["consent"], "text" | "version">;
  requiresInvitation: boolean;
}

type BrowserSignupResult = { ok: true; membership: Membership; created: boolean } | { ok: false; error: JoinError };

export type AssistantKind = "chatgpt" | "claude" | "grok" | "local_agent" | "web";

export interface PublicUpdate {
  summary: string;
  at: string;
  kind: string;
  actionRequired?: boolean;
  deadlineAt?: string;
  crowdType?: string;
  venueName?: string;
  pivotStatus?: string;
  city?: string;
  externalUrl?: string;
  attribution?: string;
  recId?: string;
}

export interface SavedProfileFields {
  firstName: string | null;
  about: unknown;
  interests: unknown;
  neighborhood: unknown;
  homeCity: unknown;
  waitlistCity?: unknown;
  dealbreakers?: unknown;
  redLines?: unknown;
  tags?: readonly StructuredTagRecord[] | unknown;
  workModes?: MemberWorkModes;
  exchangeEnabled?: boolean;
}

export interface ConnectedGoogleView {
  connected: boolean;
  lastSyncedAt?: string;
  connectUrl: string;
}

export interface ListingDraftInput {
  side: ExchangeSide;
  category: ExchangeCategory;
  subCategory?: string;
  mode: ExchangeMode;
  title: string;
  summary: string;
  neighborhood?: string;
  priceCents?: number | null;
  tags?: string[];
}

export interface SubmitProfileExtras {
  tags?: string[];
  removeTags?: string[];
  listingDraft?: ListingDraftInput;
}

export interface ExternalFeedbackInput {
  recId: string;
  action: ExternalRecFeedbackAction;
}

export interface SetAvailabilityInput {
  days?: string[];
  windows?: string[];
  quietHours?: { start: string; end: string };
  timezone?: string;
  notes?: string;
}

export interface SetRedLinesInput {
  redLines: string[];
  mode?: "merge" | "replace";
}

export interface MemberDomainsView {
  enabledDomains: DomainId[];
  availableDomains: DomainId[];
  workModes?: MemberWorkModes;
  exchangeEnabled?: boolean;
}

export interface ManageDomainsInput {
  enable?: DomainId[];
  disable?: DomainId[];
  workModes?: Partial<MemberWorkModes>;
}

export interface ManageDomainsResult {
  ok: boolean;
  enabledDomains: DomainId[];
  availableDomains: DomainId[];
  blocked: BlockedDomain[];
  workModes?: MemberWorkModes;
  error?: string;
}

export interface LeakContext {
  forbidden?: string[];
  facts?: string[];
  allow?: string[];
}

export interface LookingForEntry {
  ref: string;
  number: number;
  kind: "want" | "intent" | "request" | "posting";
  summary: string;
  status: "active" | "paused" | "waiting_on_you" | "open";
  inProgress: boolean;
  endsAt: number | null;
}

export interface LookingForView {
  entries: LookingForEntry[];
  closedRecently: { ref: string; summary: string; closedAt: number }[];
  checkWithPerson: { ref: string; summary: string; reason: "said_not_wanted" | "ended_recently" }[];
}

type LookingForChange = "pause" | "resume";

export type LookingForResult =
  | { kind: "applied"; entry: LookingForEntry; notice: string }
  | { kind: "unchanged"; entry: LookingForEntry }
  | { kind: "refused"; reason: "unknown_ref" | "daily_limit" | "closed" | "posting" | "adults_only" | "texts_off" | "not_member" };

export interface PhotoHolding {
  number: number;
  name: string | null;
  addedOn: string;
  sharedWith: { firstName: string; state: PhotoAccessState }[];
}

export interface PhotoHoldingsView { text: string; photos: PhotoHolding[] }

export type PhotoRequestStatus = "texted" | "done" | "refused" | "unavailable";

interface PhotoRequestResult { status: PhotoRequestStatus; text: string }

export interface PlatformHooks {
  cloudAuthorityRequired?(app: McpAppId): boolean;
  beginCloudOAuth?(app: McpAppId, requestId: string): Promise<{url:string;setCookie:string}|undefined>;
  cloudGrantAuthority?(app: McpAppId, req: Request, resource: string): Promise<CloudGrantAuthority | "unavailable" | undefined>;
  validateCloudGrant?(grant: Grant): Promise<"valid" | "invalid" | "unavailable">;
  normalizePhone(input: unknown): string | undefined;
  startOtp(app: McpAppId, e164: string, ip: string): Promise<{ ok: true } | { ok: false; error: "rate_limited" | "unavailable" }>;
  verifyOtp(app: McpAppId, e164: string, code: string, ip: string): Promise<boolean>;
  login(e164: string): Promise<{ personId: string | null } | "held">;
  personFor(e164: string): Promise<string | null>;
  phoneKey(e164: string): string;
  personForKey(phoneKey: string): Promise<string | null>;
  grantOwner(phoneKey: string): Promise<{ personId: string | null; held: boolean }>;
  grantIsBanned(phoneKey: string, personId: string | null): Promise<boolean>;
  signupAgeAllowed(phoneKey: string, app: McpAppId, at: number): Promise<boolean>;
  status(personId: string, app: McpAppId, phoneKey: string): Promise<PublicStatus>;
  minorMember(personId: string, phoneKey: string): Promise<boolean>;
  minorNotice?(personId: string, app: McpAppId, phoneKey: string): Promise<MinorNotice | undefined>;
  readProfile(personId: string, app: McpAppId, phoneKey: string): Promise<SavedProfileFields | undefined>;
  leakContext?(personId: string, app: McpAppId, phoneKey: string): Promise<LeakContext | undefined>;
  submitProfile?(personId: string, app: McpAppId, phoneKey: string, text: string, extras?: SubmitProfileExtras): Promise<"accepted" | "not_member" | "stopped" | { status: "accepted"; nextQuestion?: string }>;
  setAvailability?(personId: string, app: McpAppId, phoneKey: string, input: SetAvailabilityInput): Promise<{ ok: boolean; summary?: string; error?: string }>;
  setRedLines?(personId: string, app: McpAppId, phoneKey: string, input: SetRedLinesInput): Promise<{ ok: boolean; redLines?: string[]; error?: string }>;
  memberDomains?(personId: string, app: McpAppId, phoneKey: string): Promise<MemberDomainsView | undefined>;
  googleConnection?(personId: string, app: McpAppId, phoneKey: string): Promise<ConnectedGoogleView | undefined>;
  manageDomains?(personId: string, app: McpAppId, phoneKey: string, input: ManageDomainsInput): Promise<ManageDomainsResult>;
  lookingFor?(personId: string, app: McpAppId, phoneKey: string): Promise<LookingForView | undefined>;
  changeLookingFor?(personId: string, app: McpAppId, phoneKey: string, grantId: string, ref: string, change: LookingForChange): Promise<LookingForResult>;
  photoHoldings?(personId: string, app: McpAppId, phoneKey: string): Promise<PhotoHoldingsView | undefined>;
  photoRequest?(personId: string, app: McpAppId, phoneKey: string, words: string): Promise<PhotoRequestResult>;
  profileSubmissionFingerprint?(app: McpAppId, grantId: string, text: string): string;
  updates?(personId: string, app: McpAppId, assistant: AssistantKind, token: string | undefined, passesLeakGate: (summary: string, allow?: readonly string[]) => boolean, feedback?: ExternalFeedbackInput): Promise<PublicUpdate[]>;
  assistantLinked?(personId: string, assistant: AssistantKind, active: boolean): Promise<void>;
  session?(app: McpAppId, req: Request, host?: McpAppId): Promise<SignedIn | "unavailable" | undefined>;
  createSession?(app: McpAppId, who: SignedIn, host?: McpAppId): Promise<string | undefined>;
  signupEnrollment?(app: McpAppId, who: SignedIn): Promise<BrowserSignup | undefined>;
  joinSignup?(app: McpAppId, who: SignedIn, input: JoinInput, invitation?: string): Promise<BrowserSignupResult>;
}

const PUBLIC_STATUS: Record<MemberStatus, PublicStatus> = {
  NotJoined: "not_joined", Invited: "invited", Onboarding: "onboarding", Active: "active", Stopped: "stopped", OnHold: "on_hold",
};

export function publicStatus(state: MembershipState | undefined, review: string | null | undefined, optedOut = false): PublicStatus {
  return PUBLIC_STATUS[connectorMembershipStatus(state ?? "", !!review, optedOut)];
}

export interface PlatformParts {
  authenticatedSiteSession?(app: AppInfo["id"], req: Request, browserCookieName?: string): Promise<Awaited<ReturnType<SessionService["authenticate"]>> | "unavailable">;
  cloudAuthorityRequired?: PlatformHooks["cloudAuthorityRequired"];
  beginCloudOAuth?: PlatformHooks["beginCloudOAuth"];
  cloudGrantAuthority?: PlatformHooks["cloudGrantAuthority"];
  validateCloudGrant?: PlatformHooks["validateCloudGrant"];
  store: PeopleStore;
  otp: OtpService;
  accounts: Accounts;
  sessions?: SessionService;
  app(id: McpAppId): AppInfo | undefined;
  cookieName?(id: McpAppId): string;
  sessionMaxAge?: number;
  secureCookie?: boolean;
  submitProfile?: (personId: string, app: McpAppId, e164: string, text: string, extras?: SubmitProfileExtras) => Promise<"accepted" | "not_member" | { status: "accepted"; nextQuestion?: string }>;
  setAvailability?: (personId: string, app: McpAppId, phoneKey: string, input: SetAvailabilityInput) => Promise<{ ok: boolean; summary?: string; error?: string }>;
  setRedLines?: (personId: string, app: McpAppId, phoneKey: string, input: SetRedLinesInput) => Promise<{ ok: boolean; redLines?: string[]; error?: string }>;
  memberDomains?: (personId: string, app: McpAppId, e164: string) => Promise<MemberDomainsView | undefined>;
  googleConnection?: (personId: string, app: McpAppId, e164: string) => Promise<ConnectedGoogleView | undefined>;
  manageDomains?: (personId: string, app: McpAppId, e164: string, input: ManageDomainsInput) => Promise<ManageDomainsResult>;
  leakContext?: (personId: string, app: McpAppId, e164: string) => Promise<LeakContext | undefined>;
  lookingFor?: (personId: string, app: McpAppId, e164: string) => Promise<LookingForView | undefined>;
  minorNotice?: (personId: string, app: McpAppId, e164: string) => Promise<MinorNotice | undefined>;
  changeLookingFor?: (personId: string, app: McpAppId, e164: string, grantId: string, ref: string, change: LookingForChange) => Promise<LookingForResult>;
  photoHoldings?: (personId: string, app: McpAppId, e164: string) => Promise<PhotoHoldingsView | undefined>;
  photoRequest?: (personId: string, app: McpAppId, e164: string, words: string) => Promise<PhotoRequestResult>;
  updates?: PlatformHooks["updates"];
  assistantLinked?: PlatformHooks["assistantLinked"];
  /** True when the app's Network holds this member (a staff or trust hold until a review). The membership row does not show it. */
  memberHeld?: (app: AppInfo["id"], memberId: string) => Promise<boolean>;
}

export function platformHooks(p: PlatformParts): PlatformHooks {
  const ownerE164 = async (personId: string, key: string): Promise<string | undefined> => {
    const who = await p.accounts.byPhoneHash(key);
    return who && who.person.id === personId ? who.e164 : undefined;
  };
  const isMemberHeld = async (personId: string, id: McpAppId): Promise<boolean> => {
    if (!p.memberHeld) return false;
    const app = p.app(id);
    if (app) {
      const m = await p.store.getMembership(personId, app.id);
      if (m && m.state !== "removed" && m.state !== "invited" && await p.memberHeld(app.id, m.memberId)) {
        return true;
      }
    }
    const memberships = await p.store.memberships(personId);
    for (const m of memberships) {
      if (m.state === "removed" || m.state === "invited" || (app && m.app === app.id)) continue;
      if (await p.memberHeld(m.app, m.memberId)) return true;
    }
    return false;
  };
  const secure = p.secureCookie !== false;
  const cookieName = (id: McpAppId, host?: McpAppId) => host === "ntwrk" && id !== host && !p.cloudAuthorityRequired?.(id)
    ? `${secure ? "__Host-" : ""}mcp_sid_${id}`
    : p.cookieName?.(id) ?? "__Host-sid";
  const siteCookie = (name: string, token: string) =>
    `${name}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${p.sessionMaxAge ?? 30 * 24 * 3600}${secure ? "; Secure" : ""}`;
  return {
    cloudAuthorityRequired: p.cloudAuthorityRequired,
    beginCloudOAuth: p.beginCloudOAuth,
    cloudGrantAuthority: p.cloudGrantAuthority,
    validateCloudGrant: p.validateCloudGrant,
    normalizePhone,
    async startOtp(id, e164, ip) {
      if(p.cloudAuthorityRequired?.(id))return {ok:false,error:"unavailable"};
      const app = p.app(id);
      if (!app) return { ok: false, error: "unavailable" };
      const r = await p.otp.start(app, e164, ip, await p.accounts.banned(e164));
      return r.ok ? { ok: true } : { ok: false, error: "rate_limited" };
    },
    async verifyOtp(id, e164, code, ip) {
      if (p.cloudAuthorityRequired?.(id)) return false;
      const app = p.app(id);
      return app ? p.otp.verify(app.id, e164, code, ip) : false;
    },
    async login(e164) {
      if ((await p.accounts.banned(e164)) || (await p.accounts.seen(e164)) === "held") return "held";
      return { personId: (await p.accounts.personFor(e164))?.id ?? null };
    },
    async personFor(e164) {
      return (await p.accounts.personFor(e164))?.id ?? null;
    },
    phoneKey: e164 => p.accounts.phoneHash(e164),
    async personForKey(key) {
      return (await p.accounts.byPhoneHash(key))?.person.id ?? null;
    },
    async grantOwner(key) {
      const phone = await p.store.findPhoneByHash(key);
      if (!phone || p.accounts.phoneHash(phone.e164) !== key) return { personId: null, held: false };
      if (phone.hold !== null) return { personId: null, held: true };
      const person = await p.store.getPerson(phone.personId);
      return { personId: person?.deletedAt === null ? person.id : null, held: false };
    },
    async grantIsBanned(key, personId) {
      return p.store.isBanned(key, personId ?? (await p.accounts.byPhoneHash(key))?.person.id ?? null);
    },
    async signupAgeAllowed(key, id, at) {
      const app = p.app(id);
      const owner = await p.accounts.byPhoneHash(key);
      const age = effectiveAgeAt(await p.store.ageStanding(owner?.person.id ?? null, key), at);
      return !!app && (age === undefined || canJoinApp(age, app));
    },
    ...(p.submitProfile ? {
      profileSubmissionFingerprint: (app: McpAppId, grantId: string, text: string) => p.accounts.profileSubmissionFingerprint(app, grantId, text),
      submitProfile: async (personId: string, id: McpAppId, key: string, text: string, extras?: SubmitProfileExtras) => {
        const e164 = await ownerE164(personId, key);
        if (!e164) return "not_member";
        if (resolveConsent(await p.store.lastConsent(e164, id)) === "opted_out") return "stopped";
        return p.submitProfile!(personId, id, e164, text, extras);
      },
    } : {}),
    ...(p.setAvailability ? {
      setAvailability: async (personId: string, id: McpAppId, key: string, input: SetAvailabilityInput) => {
        const e164 = await ownerE164(personId, key);
        if (!e164) return { ok: false, error: "not_member" };
        if (resolveConsent(await p.store.lastConsent(e164, id)) === "opted_out") return { ok: false, error: "stopped" };
        return p.setAvailability!(personId, id, key, input);
      },
    } : {}),
    ...(p.setRedLines ? {
      setRedLines: async (personId: string, id: McpAppId, key: string, input: SetRedLinesInput) => {
        const e164 = await ownerE164(personId, key);
        if (!e164) return { ok: false, error: "not_member" };
        if (resolveConsent(await p.store.lastConsent(e164, id)) === "opted_out") return { ok: false, error: "stopped" };
        return p.setRedLines!(personId, id, key, input);
      },
    } : {}),
    async memberDomains(personId: string, id: McpAppId, key: string) {
      const e164 = await ownerE164(personId, key);
      if (!e164) return undefined;
      if (await isMemberHeld(personId, id)) return undefined;
      const base: MemberDomainsView | undefined = p.memberDomains
        ? await p.memberDomains(personId, id, e164)
        : await p.accounts.memberDomains(personId, e164);
      if (!base) return undefined;
      const isAdult = base.availableDomains.includes("career") && base.availableDomains.includes("love");
      const workModes = isAdult ? (base.workModes ?? await p.accounts.getWorkModes(personId)) : undefined;
      let exchangeEnabled = isAdult ? base.exchangeEnabled : undefined;
      if (isAdult && exchangeEnabled === undefined) {
        const ms = await p.store.memberships(personId);
        const prefsHost = ms.find(m => m.state !== "removed" && m.state !== "invited" && typeof m.profile?.lanesPreferences === "object" && m.profile.lanesPreferences !== null);
        const raw = (prefsHost?.profile?.lanesPreferences as { exchangeEnabled?: unknown } | undefined)?.exchangeEnabled;
        if (typeof raw === "boolean") exchangeEnabled = raw;
      }
      return {
        enabledDomains: base.enabledDomains,
        availableDomains: base.availableDomains,
        ...(workModes !== undefined ? { workModes } : {}),
        ...(exchangeEnabled !== undefined ? { exchangeEnabled } : {}),
      };
    },
    async manageDomains(personId: string, id: McpAppId, key: string, input: ManageDomainsInput) {
      const e164 = await ownerE164(personId, key);
      if (!e164) return { ok: false, enabledDomains: [], availableDomains: [], blocked: [], error: "not_member" };
      if (resolveConsent(await p.store.lastConsent(e164, id)) === "opted_out") {
        return { ok: false, enabledDomains: [], availableDomains: [], blocked: [], error: "stopped" };
      }
      const held = await isMemberHeld(personId, id);
      if (p.manageDomains) {
        if (held) {
          const requestedDomains: DomainId[] = [
            ...new Set([
              ...(input.enable ?? []),
              ...(input.disable ?? []),
              ...(input.workModes && Object.keys(input.workModes).length > 0 ? (["career"] as const) : []),
            ]),
          ];
          const blocked: BlockedDomain[] = requestedDomains.map(domain => ({ domain, reason: "held" }));
          return { ok: false, enabledDomains: [], availableDomains: [], blocked, error: "on_hold" };
        }
        return p.manageDomains(personId, id, e164, input);
      }
      const res = await p.store.withLock(`join:${e164}`, () => p.accounts.updateDomains({
        personId,
        e164,
        enable: input.enable,
        disable: input.disable,
        ...(input.workModes ? { workModes: input.workModes } : {}),
        ...(held ? { held: true } : {}),
        originBrand: id,
        source: "mcp",
      }));
      const ok = res.blocked.length === 0 || res.applied.enabled.length > 0 || res.applied.disabled.length > 0 || res.workModes !== undefined;
      return {
        ok,
        enabledDomains: res.enabledDomains,
        availableDomains: res.availableDomains,
        blocked: res.blocked,
        ...(res.workModes ? { workModes: res.workModes } : {}),
      };
    },
    ...(p.lookingFor ? {
      lookingFor: async (personId: string, id: McpAppId, key: string) => {
        const e164 = await ownerE164(personId, key);
        return e164 ? p.lookingFor!(personId, id, e164) : undefined;
      },
    } : {}),
    ...(p.minorNotice ? {
      minorNotice: async (personId: string, id: McpAppId, key: string) => {
        const e164 = await ownerE164(personId, key);
        return e164 ? p.minorNotice!(personId, id, e164) : undefined;
      },
    } : {}),
    ...(p.changeLookingFor ? {
      changeLookingFor: async (personId: string, id: McpAppId, key: string, grantId: string, ref: string, change: LookingForChange): Promise<LookingForResult> => {
        const e164 = await ownerE164(personId, key);
        return e164 ? p.changeLookingFor!(personId, id, e164, grantId, ref, change) : { kind: "refused", reason: "not_member" };
      },
    } : {}),
    ...(p.photoHoldings ? {
      photoHoldings: async (personId: string, id: McpAppId, key: string) => {
        const e164 = await ownerE164(personId, key);
        return e164 ? p.photoHoldings!(personId, id, e164) : undefined;
      },
    } : {}),
    ...(p.photoRequest ? {
      photoRequest: async (personId: string, id: McpAppId, key: string, words: string): Promise<PhotoRequestResult> => {
        const e164 = await ownerE164(personId, key);
        return e164 ? p.photoRequest!(personId, id, e164, words) : { status: "unavailable", text: "" };
      },
    } : {}),
    ...(p.updates ? { updates: p.updates } : {}),
    ...(p.assistantLinked ? { assistantLinked: p.assistantLinked } : {}),
    ...(p.googleConnection ? {
      googleConnection: async (personId: string, id: McpAppId, key: string) => {
        const app = p.app(id);
        const e164 = await ownerE164(personId, key);
        if (!app || !e164) return undefined;
        const own = await p.accounts.activeMembership(app, { e164, personId });
        if (!own || await p.memberHeld?.(app.id, own.membership.memberId)) return undefined;
        if (await p.accounts.banned(e164, own.person) || await p.accounts.held(e164)) return undefined;
        if (await p.accounts.hasActiveSafetyHoldOrQuarantine(personId) || await p.store.minorSignalOpen(personId)) return undefined;
        const known = await p.accounts.knownAges(e164, own.person);
        if (!canBeMatched(known.effective)) return undefined;
        return p.googleConnection!(personId, id, e164);
      },
    } : {}),
    async status(personId, id, key) {
      const app = p.app(id);
      if (!app) return "not_joined";
      const e164 = await ownerE164(personId, key);
      if (!e164) return "on_hold";
      const m = await p.store.getMembership(personId, app.id);
      const held = m && m.state !== "removed" && m.state !== "invited" ? await p.memberHeld?.(app.id, m.memberId) : false;
      const optedOut = resolveConsent(await p.store.lastConsent(e164, app.id)) === "opted_out";
      return publicStatus(m?.state, m?.review ?? (held ? "hold" : null), optedOut);
    },
    async minorMember(personId, key) {
      const who = await p.accounts.byPhoneHash(key);
      if (!who || who.person.id !== personId) return true;
      return !canBeMatched(await p.accounts.lowestAge(who.e164, who.person));
    },
    async leakContext(personId, id, key) {
      const e164 = await ownerE164(personId, key);
      const extra = e164 && p.leakContext ? await p.leakContext(personId, id, e164) : undefined;
      return {
        forbidden: [key, personId, ...(e164 ? [e164] : []), ...(extra?.forbidden ?? [])],
        ...(extra?.facts?.length ? { facts: extra.facts } : {}),
        ...(extra?.allow?.length ? { allow: extra.allow } : {}),
      };
    },
    async readProfile(personId, id, key) {
      const app = p.app(id);
      const e164 = await ownerE164(personId, key);
      if (!app || !e164) return;
      const own = await p.accounts.activeMembership(app, { e164, personId });
      if (!own || await p.memberHeld?.(app.id, own.membership.memberId)) return;
      const { firstName, profile } = own.membership;
      const isAdult = canBeMatched(await p.accounts.lowestAge(e164, own.person));
      const allMemberships = await p.store.memberships(personId);
      const prefsHost = typeof profile.lanesPreferences === "object" && profile.lanesPreferences !== null
        ? own.membership
        : allMemberships.find(m => m.state !== "removed" && m.state !== "invited" && typeof m.profile?.lanesPreferences === "object" && m.profile.lanesPreferences !== null);
      const lanesPrefs = prefsHost?.profile?.lanesPreferences as { exchangeEnabled?: unknown; publicTags?: unknown } | undefined;
      const rawTags: unknown[] = [
        ...(Array.isArray(profile.tags) ? profile.tags : []),
        ...(Array.isArray(lanesPrefs?.publicTags) ? lanesPrefs.publicTags : []),
      ];
      const tagVisibleForAge = (tagId: string): boolean => {
        const node = getTagNode(tagId);
        if (!node || node.sensitive || node.adultSubstance || isProtectedCulturalFacet(TAG_FACET_TO_SPEC[node.facet])) {
          return false;
        }
        return isAdult || (node.teenAllowed && node.allAgesSafe);
      };
      const filteredTags: unknown[] = [];
      const seenTagIds = new Set<string>();
      for (const item of rawTags) {
        if (typeof item === "string") {
          const clean = item.trim();
          if (clean && tagVisibleForAge(clean) && !seenTagIds.has(clean)) { seenTagIds.add(clean); filteredTags.push(clean); }
        } else if (item && typeof item === "object" && !Array.isArray(item)) {
          const rec = item as Record<string, unknown>;
          if (rec.privacyScope === "agent_private") continue;
          const tagId = typeof rec.tagId === "string" ? rec.tagId.trim() : "";
          if (tagId && tagVisibleForAge(tagId) && !seenTagIds.has(tagId)) { seenTagIds.add(tagId); filteredTags.push(item); }
        }
      }
      const workModes = isAdult && (id === "career" || id === "ntwrk")
        ? ((profile.workModes && typeof profile.workModes === "object" && !Array.isArray(profile.workModes)
          ? profile.workModes as MemberWorkModes
          : undefined) ?? await p.accounts.getWorkModes(personId))
        : undefined;
      const rawExchange = typeof profile.exchangeEnabled === "boolean"
        ? profile.exchangeEnabled
        : (typeof lanesPrefs?.exchangeEnabled === "boolean" ? lanesPrefs.exchangeEnabled : undefined);
      const exchangeEnabled = isAdult && id === "ntwrk" ? rawExchange : undefined;
      return {
        firstName, about: profile.about, interests: profile.interests, neighborhood: profile.neighborhood, homeCity: profile.homeCity,
        ...(profile.waitlistCity !== undefined ? { waitlistCity: profile.waitlistCity } : {}),
        ...(profile.dealbreakers !== undefined ? { dealbreakers: profile.dealbreakers } : {}),
        ...(profile.redLines !== undefined ? { redLines: profile.redLines } : {}),
        ...(filteredTags.length ? { tags: filteredTags } : {}),
        ...(workModes !== undefined ? { workModes } : {}),
        ...(exchangeEnabled !== undefined ? { exchangeEnabled } : {}),
      };
    },
    async signupEnrollment(id, who) {
      const app = p.app(id);
      if (!app || app.joinMode === "waitlist") return undefined;
      const eligibility = await p.accounts.canJoin(app, who);
      if ((eligibility.person?.id ?? null) !== who.personId || (!eligibility.canJoin && eligibility.reason !== "invite_only")) return undefined;
      return { consent: app.consent, requiresInvitation: eligibility.reason === "invite_only" };
    },
    async joinSignup(id, who, input, invitation) {
      const app = p.app(id);
      if (!app || app.joinMode === "waitlist") return { ok: false, error: "invalid" };
      const view = signupAccountView(id, p.accounts.phoneHash(who.e164), who.personId);
      return p.accounts.join(app, { e164: who.e164, personId: who.personId, ...(who.browserBinding ? { session: who.browserBinding } : {}) }, input, undefined, invitation, view);
    },
    session: p.sessions && (async (id, req, host) => {
      const app = p.app(id);
      const name = cookieName(id, host);
      const token = cookieValue(req.headers.get("cookie"), name);
      const a = app && token ? await (p.authenticatedSiteSession ? p.authenticatedSiteSession(app.id, req, name) : p.sessions!.authenticate(app.id, token)) : undefined;
      if(a==="unavailable")return "unavailable";
      if (!a || (await p.accounts.held(a.session.e164))) return undefined;
      const personId = (await p.accounts.personFor(a.session.e164))?.id ?? null;
      if (a.session.personId !== null && a.session.personId !== personId) return undefined;
      return {
        e164: a.session.e164, personId, browserBinding: a.session.tokenHash,
        ...(a.session.rotatedFrom ? { rotatedFromBrowserBinding: a.session.rotatedFrom } : {}),
        ...(a.rotated ? { setCookie: siteCookie(name, a.token) } : {}),
      };
    }),
    createSession: p.sessions && (async (id, who, host) => {
      if(p.cloudAuthorityRequired?.(id))return undefined;
      const app = p.app(id);
      if (!app) return undefined;
      const { token } = await p.sessions!.create(app.id, who.e164, who.personId);
      return siteCookie(cookieName(id, host), token);
    }),
  };
}
