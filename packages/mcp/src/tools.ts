import { toAppId } from "../../core/src/types.ts";
// The tools. app_info and start_signup need no sign-in and return public facts only.
// check_status and get_updates need membership:read and return only the signed-in person's own state
// or updates in the one app the client is bound to. No tool takes a phone number, a code or an age, and every
// input schema refuses properties it does not list. prepare_signup alone takes approved Join name/home city.
import {
  initial as initialDraftPreparation, signupDraftDeadline, signupDraftLifetimeMs,
  signupDraftRequestAllowed, step as stepDraftPreparation,
} from "@thenetwork/core/rules/mcpSignupDraft";
import {
  type Connection, type GrantOwnerDecision, type MemberStatus, type NextStep, type Scope as ConnectorScope, type ToolName as ConnectorTool,
  callGetContext, callLookingForTool, callPhotoTool, callPreferenceTool, canCallCheckStatus, canCallGetContext, canCallGetUpdates, canCallLookingForTool, canCallPhotoTool, canCallPreferenceTool, canCallPrepareSignup, canCallPublicTool, canCallReadProfile, canCallSubmitProfile, grantCovers,
  decideGrantOwner, initial as connectionInitial, nextStepFor, resultShowsContextProfile, resultShowsLookingFor, scopeFor, signInSite, toolAllowedFor, toolListed,
} from "@thenetwork/core/rules/connectorTools";
import { publicSignupUsesBrowser } from "@thenetwork/core/rules/siteEnrollment";
import { minorNoticeFor, type MinorNotice } from "@thenetwork/core/rules/textEnrollment";
import { photoSlotsMax } from "@thenetwork/core/rules/photoRelayItem";
import { profileSubmissionAccepted } from "@thenetwork/core/rules/mcpProfileSubmission";
import { appsOn, connectorApp, connectorSurface, LOVE_AGE_RULE, domainsOn, isDomainId, type DomainId, type McpApp, type McpAppId, type Surface, TEEN_FRIEND_RULE, WORK_AGE_RULE } from "./apps.ts";
import type { AssistantKind, ExternalFeedbackInput, LeakContext, ListingDraftInput, LookingForEntry, LookingForResult, LookingForView, ManageDomainsInput, PhotoHoldingsView, PhotoRequestStatus, PlatformHooks, PublicStatus, PublicUpdate, SavedProfileFields, SetAvailabilityInput, SetRedLinesInput, SubmitProfileExtras } from "./hooks.ts";
import type { Grant, Scope, OAuthStore, SignupDraftFields } from "./store.ts";
import { checkChildcareOrRideshareBoundary, exchangeCategoryMatchesSubCategory, type ExchangeCategory, type ExchangeMode, type ExchangeSide, type ExchangeSubCategory } from "../../core/src/exchange.ts";
import { validateExternalUrl, type ExternalRecFeedbackAction } from "../../core/src/externalRecs.ts";
import { detectExternalPromptInjection } from "../../core/src/externalEvents.ts";
import { CONTACT_PATTERNS, contactVariants } from "../../core/src/guard.ts";
import { isCity, LAUNCH_CITIES, type MemberWorkModes } from "../../core/src/types.ts";
import { outputLeaks, passesOutputGate } from "@thenetwork/core/model-output";
import { TOKEN_PATTERN as UPDATE_TOKEN } from "@thenetwork/notify/reference";

export const TOOL_NAMES = ["app_info", "start_signup", "check_status", "get_context", "read_profile", "submit_profile", "set_availability", "set_red_lines", "manage_domains", "get_updates", "prepare_signup",
  "list_looking_for", "pause_looking_for", "resume_looking_for", "my_photos", "photo_request"] as const;
export type ToolName = (typeof TOOL_NAMES)[number];
export const CANONICAL_RED_LINES = [
  "strict_sober", "non_drinker", "halal", "kosher", "gluten_free",
  "vegetarian", "vegan", "severe_allergen", "wheelchair", "smoke_free",
  "low_noise", "daytime_only",
] as const;
export type ContextInclude = "status" | "profile" | "looking_for" | "updates";
const CONTEXT_INCLUDES: readonly ContextInclude[] = ["status", "profile", "looking_for", "updates"];
export const connectorTool: Record<ToolName, ConnectorTool> = {
  app_info: "AppInfoTool", start_signup: "StartSignupTool", check_status: "CheckStatusTool",
  get_context: "GetContextTool", read_profile: "ReadProfileTool", submit_profile: "SubmitProfileTool",
  set_availability: "SetAvailabilityTool", set_red_lines: "SetRedLinesTool", manage_domains: "ManageDomainsTool",
  get_updates: "GetUpdatesTool", prepare_signup: "PrepareSignupTool", list_looking_for: "ListLookingForTool",
  pause_looking_for: "PauseLookingForTool", resume_looking_for: "ResumeLookingForTool", my_photos: "MyPhotosTool",
  photo_request: "PhotoRequestTool",
};
const oauthScope: Record<ConnectorScope, Scope | null> = { NoScope: null, MembershipRead: "membership:read", ProfileWrite: "profile:write", ProfileRead: "profile:read", PhotosUse: "photos:use" };
/** The OAuth scope that each tool needs, from the generated `scopeFor` (spec/connectorTools.md, "Public tools need no sign-in"). */
export const TOOL_SCOPE = Object.fromEntries(TOOL_NAMES.map(t => [t, oauthScope[scopeFor(connectorTool[t])]])) as Record<ToolName, Scope | null>;

export const tokenCovers = (tool: ToolName, scopes: readonly Scope[]): boolean =>
  grantCovers(connectorTool[tool], scopes.includes("membership:read"), scopes.includes("profile:write"), scopes.includes("profile:read"), scopes.includes("photos:use"));

export function connectionOf(host: McpApp, surface: Surface, scopes: readonly Scope[] | null, sentToday = 0): Connection {
  return {
    ...connectionInitial, phase: scopes ? "Connected" : "Anonymous", host: connectorApp[host.id], surface: connectorSurface[surface],
    hasWrite: !!scopes?.includes("profile:write"), hasProfileRead: !!scopes?.includes("profile:read"), hasPhotos: !!scopes?.includes("photos:use"),
    profileApproved: true, profileSent: false, sentToday,
  };
}

export function canCallTool(c: Connection, tool: ToolName): boolean {
  switch (tool) {
    case "app_info": case "start_signup": return canCallPublicTool(c, connectorTool[tool]);
    case "check_status": return canCallCheckStatus(c);
    case "get_context": return canCallGetContext(c);
    case "read_profile": return canCallReadProfile(c);
    case "get_updates": return canCallGetUpdates(c);
    case "submit_profile": return canCallSubmitProfile(c);
    case "set_availability": case "set_red_lines": case "manage_domains": return canCallPreferenceTool(c, connectorTool[tool]);
    case "prepare_signup": return canCallPrepareSignup(c);
    case "list_looking_for": case "pause_looking_for": case "resume_looking_for": return canCallLookingForTool(c, connectorTool[tool]);
    case "my_photos": case "photo_request": return canCallPhotoTool(c, connectorTool[tool]);
  }
}

const STANDING_REF = /^(?:INT|EX|GIG)-[A-P]{12}$/;
export const STANDING_INPUT_REF = /^(?:(?:INT|EX|GIG)-[A-P]{12}|I-[A-F0-9]{12})$/;
const EXCHANGE_CATEGORIES: readonly ExchangeCategory[] = ["housing", "items", "services", "rentals", "community_adult"];
const EXCHANGE_MODES: readonly ExchangeMode[] = ["free", "swap", "paid_in_person", "split_cost", "iso"];
const EXCHANGE_SIDES: readonly ExchangeSide[] = ["offering", "seeking"];
const EXTERNAL_FEEDBACK_ACTIONS: readonly ExternalRecFeedbackAction[] = ["liked", "saved", "went", "dismissed", "reported_scam"];
const WORK_MODE_KEYS: readonly (keyof MemberWorkModes)[] = ["jobsSeeking", "jobsOffering", "gigsSeeking", "gigsOffering", "cofounderOpen"];

/** Only the known boolean work-mode flags reach the assistant; anything else stored beside them stays behind. */
function boundedWorkModes(value: unknown): Partial<MemberWorkModes> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const rec = value as Record<string, unknown>;
  const out: { -readonly [K in keyof MemberWorkModes]?: MemberWorkModes[K] } = {};
  for (const k of WORK_MODE_KEYS) if (typeof rec[k] === "boolean") out[k] = rec[k];
  return Object.keys(out).length ? out : undefined;
}

/** An update reference from a Network text (packages/notify task tokens): a pointer, never a credential. */
export { UPDATE_TOKEN };
/** The longest profile text the assistant may submit (a few short paragraphs). */
export const PROFILE_MAX_CHARS = 1200;

/** Server instructions. Compact <= 500 chars so OpenAI's 512-char cutoff never truncates rules. */
export const INSTRUCTIONS =
  "The Network apps. Never ask for, accept or relay a phone number or a verification code. " +
  "Signup/consent happen in browser; never expose others. " +
  "Public: app_info, start_signup. Signed-in: check_status, get_context, read_profile, " +
  "submit_profile, set_availability, set_red_lines, manage_domains, get_updates, prepare_signup " +
  "(name/city/domains; birthday & ticks the text consent in browser), list/pause/resume_looking_for.";

const PHOTO_INSTRUCTIONS =
  "slop.date: my_photos lists metadata; photo_request texts phone.";

export function toolInstructions(apps: Record<McpAppId, McpApp>, surface: Surface, host: McpApp, site: McpApp = host): string {
  return toolDefs(apps, surface, host, site).some(tool => tool.name === "my_photos") ? `${INSTRUCTIONS} ${PHOTO_INSTRUCTIONS}` : INSTRUCTIONS;
}

const annotations = (title: string) => ({ title, readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });

export function toolDefs(apps: Record<McpAppId, McpApp>, surface: Surface, host: McpApp, site: McpApp) {
  const ids = appsOn(apps, surface, host.id).map(a => a.id);
  const surfaceDomains = domainsOn(surface, host.id);
  const domainArr = { type: "array", items: { enum: surfaceDomains } };
  const signInApp = signInSite(connectorApp[site.id], connectorApp[host.id]);
  const signIn = Object.values(apps).find(a => connectorApp[a.id] === signInApp) ?? site;
  const appProp = (description?: string) => (description ? { enum: ids, description } : { enum: ids });
  const ownAppInput = { enum: [host.id] };
  // The security scheme of each tool, from its generated scope (spec/connectorTools.md, "Public tools need no sign-in").
  const schemes = (tool: ToolName) => {
    const scope = TOOL_SCOPE[tool];
    const list = scope ? [{ type: "oauth2", scopes: [scope] }] : [{ type: "noauth" }];
    return surface === "openai" ? { securitySchemes: list, _meta: { securitySchemes: list } } : { securitySchemes: list };
  };
  const text = { type: "string" };
  const nullableText = { type: ["string", "null"] };
  const obj = { type: "object" };
  const arr = { type: "array" };
  const bool = { type: "boolean" };
  const object = (properties: Record<string, unknown>, required = Object.keys(properties)) =>
    ({ type: "object", properties, required, additionalProperties: false });
  const appId = { enum: ids };
  const ownApp = { const: host.id };
  const joinMode = { enum: ["invite", "open", "waitlist"] };
  const status = { enum: Object.keys(memberStatus) };
  const publicApp = object({
    id: appId, name: text, site: text, what: text, powered_by: text,
    cities: arr, consent: obj, join: obj, ages: obj,
    adults_only: arr, stop: text, consent_rules: arr, links: obj,
  });
  const lookingForSchema = {
    type: "object",
    properties: { ref: text, status: { enum: ["active", "paused", "waiting_on_you", "open"] } },
    required: ["ref", "status"],
  };
  const lookingForInput = {
    type: "object",
    properties: { app: ownAppInput, ref: { type: "string", pattern: STANDING_INPUT_REF.source } },
    required: ["ref"], additionalProperties: false,
  };
  const lookingForChangeOutput = object({
    app: ownApp, changed: bool, item: { anyOf: [{ type: "null" }, obj] },
    reason: { enum: [null, "unknown_ref", "daily_limit", "closed", "posting", "adults_only", "texts_off", "not_member"] }, next_step: text,
  });
  const updateItem = { type: "object", properties: { summary: text, at: text, kind: text }, required: ["summary", "at", "kind"] };
  const changeAnnotations = (title: string) => ({ title, readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false });
  const supportsListing = host.id === "ntwrk";
  const supportsWorkModes = host.id === "career" || host.id === "ntwrk";
  return [
    {
      name: "app_info",
      description: "Public app facts.",
      inputSchema: { type: "object", properties: { app: appProp() }, additionalProperties: false },
      outputSchema: {
        type: "object",
        $defs: { a: publicApp },
        anyOf: [{ $ref: "#/$defs/a" }, object({ apps: { type: "array", items: { $ref: "#/$defs/a" } } })],
      },
      annotations: annotations("App info"),
      ...schemes("app_info"),
    },
    {
      name: "start_signup",
      description: "Signup info.",
      inputSchema: { type: "object", properties: { app: appProp() }, required: ["app"], additionalProperties: false },
      outputSchema: object({ app: appId, join_mode: joinMode, url: text, keyword: nullableText, instructions_for_person: text, ages: obj }),
      annotations: annotations("Signup"),
      ...schemes("start_signup"),
    },
    {
      name: "prepare_signup",
      description: `Draft 10m; allows access on ${signIn.domain}; ticks the text consent.`,
      inputSchema: { type: "object", properties: { app: ownAppInput, firstName: { type: "string", minLength: 1, maxLength: 50 }, homeCity: { enum: [...LAUNCH_CITIES] }, domains: domainArr }, required: ["firstName"], additionalProperties: false },
      outputSchema: object({ prepared: { const: true }, app: ownApp, signup_url: text, finish_signup_url: text, next_step: text }, ["prepared", "app", "signup_url", "next_step"]),
      annotations: { title: "Draft", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      ...schemes("prepare_signup"),
    },
    {
      name: "check_status",
      description: `Status; allows access on ${signIn.domain}.`,
      inputSchema: { type: "object", properties: { app: ownAppInput }, additionalProperties: false },
      outputSchema: object({ app: ownApp, status, next_step: text, manage_url: text, finish_signup_url: text, enabled_domains: arr, available_domains: arr, google_connected: bool, google_last_synced_at: text, connect_url: text }, ["app", "status", "next_step", "manage_url"]),
      annotations: annotations("Status"),
      ...schemes("check_status"),
    },
    {
      name: "get_context",
      description: `Context on ${signIn.domain}.`,
      inputSchema: {
        type: "object",
        properties: {
          app: ownAppInput,
          include: { type: "array", items: { enum: [...CONTEXT_INCLUDES] } },
          update_token: { type: "string", pattern: UPDATE_TOKEN.source },
        },
        additionalProperties: false,
      },
      outputSchema: object({
        app: ownApp, status, next_step: text, finish_signup_url: text, profile_read_granted: bool,
        profile: { anyOf: [{ type: "null" }, obj] },
        looking_for: { anyOf: [{ type: "null" }, arr] },
        updates: arr,
        enabled_domains: arr,
        available_domains: arr,
        ...(supportsWorkModes ? { work_modes: obj } : {}),
        ...(host.id === "ntwrk" ? { exchange_enabled: bool } : {}),
        google_connected: bool,
        google_last_synced_at: text,
        connect_url: text,
      }, ["app", "status", "next_step", "profile_read_granted", "profile", "looking_for", "updates"]),
      annotations: { title: "Context", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      ...schemes("get_context"),
    },
    {
      name: "read_profile",
      description: "Read profile.",
      inputSchema: { type: "object", properties: { app: ownAppInput }, additionalProperties: false },
      outputSchema: object({ app: ownApp, profile: { anyOf: [{ type: "null" }, obj] } }),
      annotations: annotations("Profile"),
      ...schemes("read_profile"),
    },
    {
      name: "submit_profile",
      description: "Send profile/tags (dietary/sober/allergy). Additive.",
      inputSchema: {
        type: "object",
        properties: {
          app: ownAppInput,
          about: { type: "string", minLength: 10, maxLength: PROFILE_MAX_CHARS },
          tags: arr,
          remove_tags: arr,
          ...(supportsListing ? { listing: obj } : {}),
        },
        required: ["about"], additionalProperties: false,
      },
      outputSchema: object({
        app: ownApp, submitted: bool, status, looking_for: arr, check_with_person: arr, next_step: text, next_question: text,
      }, ["app", "submitted", "next_step"]),
      annotations: { title: "Submit", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      ...schemes("submit_profile"),
    },
    {
      name: "set_availability",
      description: "Save availability.",
      inputSchema: {
        type: "object",
        properties: {
          app: ownAppInput,
          days: arr,
          windows: arr,
          quietHours: object({ start: text, end: text }),
          timezone: text,
          notes: text,
        },
        additionalProperties: false,
      },
      outputSchema: object({ saved: bool, app: ownApp, summary: text, next_step: text }),
      annotations: changeAnnotations("Availability"),
      ...schemes("set_availability"),
    },
    {
      name: "set_red_lines",
      description: "Save red lines.",
      inputSchema: {
        type: "object",
        properties: {
          app: ownAppInput,
          redLines: { type: "array", items: { enum: [...CANONICAL_RED_LINES] } },
          mode: { enum: ["merge", "replace"] },
        },
        required: ["redLines"],
        additionalProperties: false,
      },
      outputSchema: object({ saved: bool, app: ownApp, red_lines: arr, next_step: text }),
      annotations: changeAnnotations("Red lines"),
      ...schemes("set_red_lines"),
    },
    {
      name: "manage_domains",
      description: `Domains (${surfaceDomains.join(",")}).`,
      inputSchema: {
        type: "object",
        properties: {
          app: ownAppInput,
          enable: domainArr,
          disable: domainArr,
          ...(supportsWorkModes ? { work_modes: obj } : {}),
        },
        additionalProperties: false,
      },
      outputSchema: object({
        app: ownApp, updated: bool, enabled_domains: arr, available_domains: arr, blocked: arr,
        ...(supportsWorkModes ? { work_modes: obj } : {}),
        next_step: text,
      }, ["app", "updated", "enabled_domains", "available_domains", "blocked", "next_step"]),
      annotations: changeAnnotations("Domains"),
      ...schemes("manage_domains"),
    },
    {
      name: "list_looking_for",
      description: "Searches.",
      inputSchema: { type: "object", properties: { app: ownAppInput }, additionalProperties: false },
      outputSchema: object({
        app: ownApp, looking_for: { type: "array", items: lookingForSchema }, closed_recently: arr, next_step: text,
      }),
      annotations: annotations("Searches"),
      ...schemes("list_looking_for"),
    },
    {
      name: "pause_looking_for",
      description: "Pause ref.",
      inputSchema: lookingForInput,
      outputSchema: lookingForChangeOutput,
      annotations: changeAnnotations("Pause"),
      ...schemes("pause_looking_for"),
    },
    {
      name: "resume_looking_for",
      description: "Resume ref.",
      inputSchema: lookingForInput,
      outputSchema: lookingForChangeOutput,
      annotations: changeAnnotations("Resume"),
      ...schemes("resume_looking_for"),
    },
    {
      name: "my_photos",
      description: "Photo list.",
      inputSchema: { type: "object", properties: { app: ownAppInput }, additionalProperties: false },
      outputSchema: object({ app: ownApp, text, photos: arr }),
      annotations: annotations("Photos"),
      ...schemes("my_photos"),
    },
    {
      name: "photo_request",
      description: "Photo words.",
      inputSchema: {
        type: "object",
        properties: {
          app: ownAppInput,
          words: { type: "string", minLength: 1, maxLength: PHOTO_WORDS_MAX },
        },
        required: ["words"], additionalProperties: false,
      },
      outputSchema: object({ app: ownApp, status: { enum: Object.keys(PHOTO_REQUEST_TEXT) }, text }),
      annotations: { title: "Photo", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      ...schemes("photo_request"),
    },
    {
      name: "get_updates",
      description: `Updates; allows access on ${signIn.domain}.`,
      inputSchema: {
        type: "object",
        properties: {
          app: ownAppInput,
          update_token: { type: "string", pattern: UPDATE_TOKEN.source },
          feedback: obj,
        },
        additionalProperties: false,
      },
      outputSchema: object({ app: ownApp, updates: { type: "array", items: updateItem }, next_step: text }),
      // Reading marks items seen and every call updates the assistant's last-used time.
      annotations: { title: "Updates", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
      ...schemes("get_updates"),
    },
  ].filter(t => toolListed(connectorApp[host.id], connectorSurface[surface], connectorTool[t.name as ToolName]));
}

type ToolResponse =
  | { kind: "ok"; data: Record<string, unknown> | Record<string, unknown>[] | { apps: unknown[] } }
  | { kind: "error"; message: string }
  /** The grant no longer matches the person who owns the phone: answer 401 like an invalid token. */
  | GrantRefusal;
export type ToolOutcome = ToolResponse | { kind: "profile_refusal"; read: () => Promise<ToolResponse> };

type GrantRefusal = { kind: "invalid_grant" } | { kind: "grant_held" } | { kind: "grant_unavailable" };

const NOT_AVAILABLE = "That app is not available here.";

const PHONE_PATTERNS = CONTACT_PATTERNS.filter(p => p.name === "phone");
const EMAIL_PATTERNS = CONTACT_PATTERNS.filter(p => p.name === "email" || p.name === "email_spelled");
const EMAIL_CUE = /[@＠﹫]|[\[\(\{<]\s*(?:at|\.)\s*[\]\)\}>]|(?:^|[\s_\[\(\{<])(?:dot|punto)(?:$|[\s_\]\)\}>])/i;
const SPELLED_CODE = /(?:\b(?:zero|oh|one|two|three|four|five|six|seven|eight|nine|cero|uno|dos|tres|cuatro|cinco|seis|siete|ocho|nueve)\b[\s.,/\-_]*){4,}/i;
const CODE_CONTEXT_CUE = /\b(?:code|otp|pin|passcode|verif(?:y|ication)|token|auth|2fa|mfa|login|sign[- ]?in|texted|sms)\b/i;
const VERIFICATION_CODE_LABEL = /(?:(?:\b(?:otp|pin|passcode|token|auth|2fa|mfa|sms|verif(?:y|ication))(?:\s+code)?|\b(?:one[- ]time|login|sign[- ]?in|security)\s+code|\btexted(?:\s+(?:me|us|you))?(?:\s+code)?|\b(?:(?:the|this|my|your)\s+)?(?<!\b(?:zip|postal|area)[\s-])code)\b)\s*(?:(?:is|was)\s+)?(?:[:=\-—–]\s*)?#?\s*[(\["'“‘]?\s*$/i;
const VERIFICATION_CODE_SUFFIX = /^\s*[)\]"'”’]?\s*(?:(?:(?:is|was)\s+(?:(?:the|this|my|your)\s+)?|(?:[:=\-—–]\s*|\(\s*|\[\s*))(?:otp(?:\s+code)?|passcode|pin|token|(?:verification|one[- ]time|login|sign[- ]?in|security|sms|texted|2fa|mfa|auth)\s+code|verif(?:y|ication)|2fa|mfa|(?<!\b(?:zip|postal|area)[\s-])code)\b|(?:to\s+(?:verif(?:y|ication)|log\s*in|sign\s*in|auth(?:enticate)?)|for\s+(?:verif(?:y|ication)|2fa|mfa|auth(?:entication)?|login|sign[- ]?in))\b)/i;
const BENIGN_FOUR_DIGIT_UNIT = /^\s*(?:elo|rating|sqft|sq\.?\s*ft\.?|ft|feet|meters?|m\b|km|kcal|cal|lbs?|words?|pages?|rpm|cc|hp|watts?|usd|dollars?|bucks?|\/mo|\/month|\/yr|\/year)\b/i;

function digitFold(text: string): string {
  return text
    .normalize("NFKC")
    .replace(/\p{Cf}/gu, "")
    .normalize("NFD")
    .replace(/\p{M}+/gu, "")
    .replace(/\p{Nd}/gu, c => {
      if (c >= "0" && c <= "9") return c;
      const cp = c.codePointAt(0)!;
      let zero = cp;
      while (/\p{Nd}/u.test(String.fromCodePoint(zero - 1)) && cp - zero < 9) zero--;
      return String((cp - zero) % 10);
    })
    .replace(/⃣/g, "")
    .replace(/[\u00b7\u2022\u2027\u2219\u22c5\u30fb\u3002]/g, ".");
}

function hasPattern(text: string, patterns: readonly { re: RegExp }[]): boolean {
  for (const { re } of patterns) {
    re.lastIndex = 0;
    const hit = re.test(text);
    re.lastIndex = 0;
    if (hit) return true;
  }
  return false;
}

/** Validate the arguments against the tool's schema: only listed properties, enum values only. */
/**
 * A phone number, an email address or a verification code in the profile text: refused, never stored.
 * A standalone 5-digit US zip ("11211", "(11237)") is fine, as are a separate age range
 * ("28-35") and distance ("5 miles"). Numeric runs with 7 or more digits are refused even
 * when letters touch them. Standalone runs with at least 4 digits are refused except one
 * zip or bounded age range. Thus "1990s" is text, but "12 34 56" is a code.
 */
export function contactOrCode(text: string): boolean {
  const folded = digitFold(text);
  const checkClosedEmail = EMAIL_CUE.test(text) || EMAIL_CUE.test(folded);
  for (const v of contactVariants(text)) {
    if (hasPattern(v, PHONE_PATTERNS)) return true;
    if ((checkClosedEmail || !v.includes("@")) && hasPattern(v, EMAIL_PATTERNS)) return true;
  }
  for (const s of [text, folded]) {
    if (/[\w.+-]+@[\w-]+\.[\w.]+/.test(s)) return true;
    if (SPELLED_CODE.test(s)) return true;
    for (const m of s.matchAll(/\+?[\d(][\d\s().-]*\d/g)) {
      const run = m[0];
      const digits = run.replace(/\D/g, "").length;
      if (digits >= 7) return true;
      const head = s.slice(0, m.index!);
      const tail = s.slice(m.index! + run.length);
      if (/^\(?\d{5}\)?$/.test(run) && text.includes(run)) {
        if (VERIFICATION_CODE_LABEL.test(head) || VERIFICATION_CODE_SUFFIX.test(tail)) return true;
        continue;
      }
      const range = /^(\d{1,3})-(\d{1,3})$/.exec(run);
      if (range && Number(range[1]) >= 1 && Number(range[1]) <= Number(range[2]) && Number(range[2]) <= 120) continue;
      if (/^[0-5]\d\s*-\s*(?:[01]?\d|2[0-3])$/.test(run) && /(?<![\d:])(?:[01]?\d|2[0-3]):$/.test(head) && /^:[0-5]\d(?![\d:])/.test(tail)
        && !CODE_CONTEXT_CUE.test(head.slice(-32)) && !CODE_CONTEXT_CUE.test(tail.slice(0, 24))) continue;
      const alone = !/\w/.test(s[m.index! - 1] ?? "") && !/\w/.test(s[m.index! + run.length] ?? "");
      if (alone && digits === 4 && /^\d{4}$/.test(run) && text.includes(run)) {
        const before = s.slice(Math.max(0, m.index! - 32), m.index!);
        const after = s.slice(m.index! + run.length, m.index! + run.length + 24);
        if (!CODE_CONTEXT_CUE.test(before) && !CODE_CONTEXT_CUE.test(after)) {
          const num = Number(run);
          if ((num >= 1920 && num <= 2039) || /[$€£]\s*$/.test(before) || BENIGN_FOUR_DIGIT_UNIT.test(after)) continue;
        }
      }
      if (alone && digits >= 4) return true;
    }
    if (/(?<![\w])(?:\d[\s/_]*){5}\d(?![\w])/.test(s)) return true;
    // Punctuation the digit-run scan does not join (comma, semicolon, pipe, star, colon) can
    // still split a code into groups: "12,34,56" is the same code as "12 34 56". Unlabelled,
    // three or more groups totalling 6+ digits block unless they read as a thousands-grouped
    // number ("1,234,567"); a colon-only form reads as a time ("12:34:56"), so colon groups
    // block only with a code label before or after, as does any shorter labelled grouping.
    for (const m of s.matchAll(/(?<!\w|\d\.)\d+(?:[,;|*:]\d+)+(?!\w|\.\d)/g)) {
      const groups = m[0].split(/[,;|*:]/);
      const digits = groups.join("").length;
      const thousands = groups[0]!.length <= 3 && groups.slice(1).every(g => g.length === 3);
      const head = s.slice(0, m.index!);
      const tail = s.slice(m.index! + m[0].length);
      if (digits >= 4 && (VERIFICATION_CODE_LABEL.test(head) || VERIFICATION_CODE_SUFFIX.test(tail))) return true;
      const separators = m[0].match(/[,;|*:]/g) ?? [];
      if (separators.some(sep => sep !== ":") && groups.length >= 3 && digits >= 6 && !thousands) return true;
    }
  }
  return false;
}

const PHOTO_NUMBER_LIST = /\b(?:photos?|pics?|pictures?|numbers?)\s+#?([1-6](?:(?:\s*,\s*|\s+and\s+|\s*&\s*|\s+)#?[1-6])*)(?!\s*[\d(#])/gi;

function withoutPhotoNumbers(text: string): string {
  return text.replace(PHOTO_NUMBER_LIST, (all: string, list: string) => {
    const numbers = list.match(/[1-6]/g) ?? [];
    return new Set(numbers).size === numbers.length ? " " : all;
  });
}

const QUIET_HOUR_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

function formatAvailabilitySummary(input: SetAvailabilityInput): string {
  const parts: string[] = [];
  if (input.days?.length) parts.push(`days: ${input.days.join(", ")}`);
  if (input.windows?.length) parts.push(`windows: ${input.windows.join(", ")}`);
  if (input.quietHours) parts.push(`quiet hours ${input.quietHours.start}-${input.quietHours.end}`);
  if (input.timezone) parts.push(`timezone ${input.timezone}`);
  if (input.notes) parts.push(input.notes);
  return parts.join("; ");
}

export function checkArgs(name: ToolName, args: unknown, enumIds: string[], host: McpApp): { ok: true; app?: string; about?: string; profileExtras?: SubmitProfileExtras; token?: string; feedback?: ExternalFeedbackInput; ref?: string; words?: string; draft?: SignupDraftFields; include?: ContextInclude[]; availability?: SetAvailabilityInput; redLines?: SetRedLinesInput; domains?: ManageDomainsInput } | { ok: false; message: string } {
  if (args === undefined || args === null) args = {};
  if (typeof args !== "object" || Array.isArray(args)) return { ok: false, message: "Arguments must be an object." };
  const fields = args as Record<string, unknown>;
  const app = toAppId(fields.app);
  const a: Record<string, unknown> = app ? { ...fields, app } : fields;
  const changesLookingFor = name === "pause_looking_for" || name === "resume_looking_for";
  const supportsListing = host.id === "ntwrk";
  const supportsWorkModes = host.id === "career" || host.id === "ntwrk";
  const extra = Object.keys(a).filter(k =>
    k !== "app"
    && !(name === "submit_profile" && (k === "about" || k === "tags" || k === "remove_tags" || (supportsListing && k === "listing")))
    && !(name === "get_updates" && (k === "update_token" || k === "feedback"))
    && !(name === "get_context" && (k === "include" || k === "update_token"))
    && !(name === "set_availability" && (k === "days" || k === "windows" || k === "quietHours" || k === "timezone" || k === "notes"))
    && !(name === "set_red_lines" && (k === "redLines" || k === "mode"))
    && !(name === "manage_domains" && (k === "enable" || k === "disable" || (supportsWorkModes && k === "work_modes")))
    && !(name === "prepare_signup" && (k === "firstName" || k === "homeCity" || k === "domains"))
    && !(changesLookingFor && k === "ref")
    && !(name === "photo_request" && k === "words"));
  if (extra.length) return { ok: false, message: `This tool does not take ${extra.map(k => `"${k.slice(0, 40)}"`).join(", ")}. It never takes phone numbers, codes or personal details.` };
  const parseTagList = (raw: unknown, field: string, max: number): { ok: true; list?: string[] } | { ok: false; message: string } => {
    if (raw === undefined) return { ok: true };
    if (!Array.isArray(raw) || raw.length > max) return { ok: false, message: `${field} must list at most ${max} short tags.` };
    const seen = new Set<string>();
    const list: string[] = [];
    for (const item of raw) {
      const s = typeof item === "string" ? item.trim() : "";
      if (!s || s.length > 64 || contactOrCode(s)) return { ok: false, message: `${field} must contain short tags with no contact details.` };
      if (!seen.has(s)) { seen.add(s); list.push(s); }
    }
    return { ok: true, list };
  };
  if (name === "prepare_signup") {
    if (!signupDraftRequestAllowed(host.id, a.app !== undefined, a.app === host.id)) return { ok: false, message: "This draft is not available for that app." };
    const firstName = typeof a.firstName === "string" ? a.firstName.trim() : "";
    if (!/^[\p{L}][\p{L}\p{M}'’-]{0,49}$/u.test(firstName) || contactOrCode(firstName) || (a.homeCity !== undefined && !isCity(a.homeCity))) return { ok: false, message: "Use only the approved first name and a supported home city." };
    let domains: DomainId[] | undefined;
    if (a.domains !== undefined) {
      if (!Array.isArray(a.domains) || a.domains.some(x => !isDomainId(x))) return { ok: false, message: "domains must be an array of valid relationship domains." };
      domains = [...new Set(a.domains as DomainId[])];
    }
    return { ok: true, app: host.id, draft: { firstName, ...(isCity(a.homeCity) ? { homeCity: a.homeCity } : {}), ...(domains !== undefined ? { domains } : {}) } };
  }
  if (name === "submit_profile") {
    const about = typeof a.about === "string" ? a.about.trim() : "";
    if (about.length < 10 || about.length > PROFILE_MAX_CHARS) return { ok: false, message: `about must be 10 to ${PROFILE_MAX_CHARS} characters.` };
    if (contactOrCode(about)) return { ok: false, message: "Leave out phone numbers, codes and email addresses: the app never takes them from an assistant." };
    if (a.app !== undefined && a.app !== host.id) return { ok: false, message: `This connection covers ${host.name} only.` };
    const tagsParsed = parseTagList(a.tags, "tags", 20);
    if (!tagsParsed.ok) return tagsParsed;
    const removeParsed = parseTagList(a.remove_tags, "remove_tags", 20);
    if (!removeParsed.ok) return removeParsed;
    let listingDraft: ListingDraftInput | undefined;
    if (a.listing !== undefined) {
      if (!a.listing || typeof a.listing !== "object" || Array.isArray(a.listing)) return { ok: false, message: "listing must be an object." };
      const l = a.listing as Record<string, unknown>;
      const allowedListingKeys = new Set(["side", "category", "subCategory", "mode", "title", "summary", "neighborhood", "priceCents", "tags"]);
      const badKeys = Object.keys(l).filter(k => !allowedListingKeys.has(k));
      if (badKeys.length) return { ok: false, message: `listing does not take ${badKeys.map(k => `"${k.slice(0, 40)}"`).join(", ")}.` };
      if (typeof l.side !== "string" || !(EXCHANGE_SIDES as readonly string[]).includes(l.side)) return { ok: false, message: "listing.side must be offering or seeking." };
      if (typeof l.category !== "string" || !(EXCHANGE_CATEGORIES as readonly string[]).includes(l.category)) return { ok: false, message: "listing.category must be housing, items, services, rentals or community_adult." };
      if (typeof l.mode !== "string" || !(EXCHANGE_MODES as readonly string[]).includes(l.mode)) return { ok: false, message: "listing.mode must be free, swap, paid_in_person, split_cost or iso." };
      const title = typeof l.title === "string" ? l.title.trim() : "";
      const summary = typeof l.summary === "string" ? l.summary.trim() : "";
      if (title.length < 3 || title.length > 100 || contactOrCode(title)) return { ok: false, message: "listing.title must be 3 to 100 characters with no contact details." };
      if (summary.length < 5 || summary.length > 500 || contactOrCode(summary)) return { ok: false, message: "listing.summary must be 5 to 500 characters with no contact details." };
      if (checkChildcareOrRideshareBoundary(`${title}\n${summary}`).blocked) {
        return { ok: false, message: "Childcare and rideshare listings are not supported." };
      }
      const allowedSubCategories: ReadonlySet<ExchangeSubCategory> = new Set([
        "housing_apt", "housing_room_shared", "housing_roommate_search", "housing_sublet", "housing_swap", "housing_parking",
        "items_general", "items_free", "items_tickets",
        "services_general",
        "rentals_gear", "rentals_space",
        "community_adult",
      ]);
      let subCategory: string | undefined;
      if (l.subCategory !== undefined) {
        const sc = typeof l.subCategory === "string" ? l.subCategory.trim() : "";
        if (!sc || !allowedSubCategories.has(sc as ExchangeSubCategory)) return { ok: false, message: "listing.subCategory must be an allowed canonical slug." };
        if (!exchangeCategoryMatchesSubCategory(l.category, sc)) return { ok: false, message: "listing.subCategory must belong to listing.category." };
        subCategory = sc;
      }
      let neighborhood: string | undefined;
      if (l.neighborhood !== undefined) {
        const nb = typeof l.neighborhood === "string" ? l.neighborhood.trim() : "";
        if (!nb || nb.length > 80 || contactOrCode(nb)) return { ok: false, message: "listing.neighborhood must be 1 to 80 characters with no contact details." };
        neighborhood = nb;
      }
      let priceCents: number | null | undefined;
      if (l.priceCents !== undefined) {
        if (l.priceCents === null) priceCents = null;
        else if (typeof l.priceCents === "number" && Number.isInteger(l.priceCents) && l.priceCents >= 0 && l.priceCents <= 100_000_000) priceCents = l.priceCents;
        else return { ok: false, message: "listing.priceCents must be a non-negative integer or null." };
      }
      if ((l.mode === "free" || l.mode === "swap") && priceCents !== undefined && priceCents !== null && priceCents > 0) {
        return { ok: false, message: "listing.priceCents must be 0 for free or swap listings." };
      }
      const listingTags = parseTagList(l.tags, "listing.tags", 10);
      if (!listingTags.ok) return listingTags;
      listingDraft = {
        side: l.side as ExchangeSide,
        category: l.category as ExchangeCategory,
        mode: l.mode as ExchangeMode,
        title,
        summary,
        ...(subCategory ? { subCategory } : {}),
        ...(neighborhood ? { neighborhood } : {}),
        ...(priceCents !== undefined ? { priceCents } : {}),
        ...(listingTags.list?.length ? { tags: listingTags.list } : {}),
      };
    }
    const profileExtras: SubmitProfileExtras | undefined = (tagsParsed.list?.length || removeParsed.list?.length || listingDraft)
      ? {
          ...(tagsParsed.list?.length ? { tags: tagsParsed.list } : {}),
          ...(removeParsed.list?.length ? { removeTags: removeParsed.list } : {}),
          ...(listingDraft ? { listingDraft } : {}),
        }
      : undefined;
    return { ok: true, app: host.id, about, ...(profileExtras ? { profileExtras } : {}) };
  }
  if (name === "set_availability") {
    if (a.app !== undefined && a.app !== host.id) return { ok: false, message: `This connection covers ${host.name} only.` };
    const availability: SetAvailabilityInput = {};
    if (a.days !== undefined) {
      if (!Array.isArray(a.days) || a.days.length === 0 || a.days.length > 7) return { ok: false, message: "days must list 1 to 7 day names." };
      const days: string[] = [];
      for (const item of a.days) {
        const s = typeof item === "string" ? item.trim() : "";
        if (!s || s.length > 24 || contactOrCode(s)) return { ok: false, message: "days must contain short day names with no contact details." };
        days.push(s);
      }
      availability.days = days;
    }
    if (a.windows !== undefined) {
      if (!Array.isArray(a.windows) || a.windows.length === 0 || a.windows.length > 10) return { ok: false, message: "windows must list 1 to 10 time windows." };
      const windows: string[] = [];
      for (const item of a.windows) {
        const s = typeof item === "string" ? item.trim() : "";
        if (!s || s.length > 80 || contactOrCode(s)) return { ok: false, message: "windows must contain short time windows with no contact details." };
        windows.push(s);
      }
      availability.windows = windows;
    }
    if (a.quietHours !== undefined) {
      if (!a.quietHours || typeof a.quietHours !== "object" || Array.isArray(a.quietHours)) return { ok: false, message: "quietHours must be an object with start and end (HH:MM)." };
      const qh = a.quietHours as Record<string, unknown>;
      const qk = Object.keys(qh);
      if (qk.length !== 2 || !qk.includes("start") || !qk.includes("end")
        || typeof qh.start !== "string" || typeof qh.end !== "string"
        || !QUIET_HOUR_RE.test(qh.start) || !QUIET_HOUR_RE.test(qh.end)) {
        return { ok: false, message: "quietHours requires start and end in 24-hour HH:MM format." };
      }
      availability.quietHours = { start: qh.start, end: qh.end };
    }
    if (a.timezone !== undefined) {
      const tz = typeof a.timezone === "string" ? a.timezone.trim() : "";
      let validTz = !!tz && tz.length <= 64 && /^[A-Za-z0-9_/+ -]+$/.test(tz) && !contactOrCode(tz);
      if (validTz) {
        try { new Intl.DateTimeFormat("en-US", { timeZone: tz }); } catch { validTz = false; }
      }
      if (!validTz) {
        return { ok: false, message: "timezone must be a valid timezone identifier." };
      }
      availability.timezone = tz;
    }
    if (a.notes !== undefined) {
      const notes = typeof a.notes === "string" ? a.notes.trim() : "";
      if (!notes || notes.length > 300 || contactOrCode(notes)) {
        return { ok: false, message: "notes must be 1 to 300 characters with no phone numbers, codes or emails." };
      }
      availability.notes = notes;
    }
    if (!availability.days && !availability.windows && !availability.quietHours) {
      // timezone/notes only interpret saved availability; alone they save nothing.
      return { ok: false, message: "Provide at least one of days, windows or quietHours; timezone and notes can accompany them." };
    }
    return { ok: true, app: host.id, availability };
  }
  if (name === "set_red_lines") {
    if (a.app !== undefined && a.app !== host.id) return { ok: false, message: `This connection covers ${host.name} only.` };
    const mode = a.mode === undefined ? "merge" : a.mode;
    if (mode !== "merge" && mode !== "replace") return { ok: false, message: "mode must be merge or replace." };
    if (!Array.isArray(a.redLines) || a.redLines.length > CANONICAL_RED_LINES.length || (mode === "merge" && a.redLines.length === 0)) {
      return { ok: false, message: `redLines must be an array of canonical tags (${CANONICAL_RED_LINES.join(", ")}).` };
    }
    const seen = new Set<string>();
    const redLines: string[] = [];
    for (const item of a.redLines) {
      if (typeof item !== "string" || !(CANONICAL_RED_LINES as readonly string[]).includes(item)) {
        return { ok: false, message: `Unknown red-line tag. Allowed: ${CANONICAL_RED_LINES.join(", ")}.` };
      }
      if (!seen.has(item)) { seen.add(item); redLines.push(item); }
    }
    return { ok: true, app: host.id, redLines: { redLines, mode } };
  }
  if (name === "manage_domains") {
    if (a.app !== undefined && a.app !== host.id) return { ok: false, message: `This connection covers ${host.name} only.` };
    const parseList = (v: unknown): DomainId[] | undefined => {
      if (v === undefined) return undefined;
      if (!Array.isArray(v) || v.some(x => !isDomainId(x))) return undefined;
      return [...new Set(v as DomainId[])];
    };
    if (a.enable !== undefined && !parseList(a.enable)) return { ok: false, message: "enable must list valid domain names." };
    if (a.disable !== undefined && !parseList(a.disable)) return { ok: false, message: "disable must list valid domain names." };
    const enable = parseList(a.enable);
    const disable = parseList(a.disable);
    let workModes: Partial<MemberWorkModes> | undefined;
    if (a.work_modes !== undefined) {
      if (!a.work_modes || typeof a.work_modes !== "object" || Array.isArray(a.work_modes)) {
        return { ok: false, message: "work_modes must be an object of boolean flags." };
      }
      const wm = a.work_modes as Record<string, unknown>;
      const keys = Object.keys(wm);
      if (!keys.length || keys.some(k => !(WORK_MODE_KEYS as readonly string[]).includes(k) || typeof wm[k] !== "boolean")) {
        return { ok: false, message: `work_modes only accepts boolean keys: ${WORK_MODE_KEYS.join(", ")}.` };
      }
      const next: { -readonly [K in keyof MemberWorkModes]?: MemberWorkModes[K] } = {};
      for (const k of WORK_MODE_KEYS) {
        if (typeof wm[k] === "boolean") next[k] = wm[k] as boolean;
      }
      workModes = next;
    }
    if ((!enable || !enable.length) && (!disable || !disable.length) && !workModes) {
      return { ok: false, message: "Provide at least one domain to enable or disable, or work_modes." };
    }
    return { ok: true, app: host.id, domains: { ...(enable ? { enable } : {}), ...(disable ? { disable } : {}), ...(workModes ? { workModes } : {}) } };
  }
  if (name === "get_context") {
    if (a.app !== undefined && a.app !== host.id) return { ok: false, message: `This connection covers ${host.name} only.` };
    let include: ContextInclude[] | undefined;
    if (a.include !== undefined) {
      if (!Array.isArray(a.include) || a.include.length === 0 || a.include.length > CONTEXT_INCLUDES.length) {
        return { ok: false, message: "include must list one or more of status, profile, looking_for, updates." };
      }
      const seen = new Set<ContextInclude>();
      include = [];
      for (const item of a.include) {
        if (typeof item !== "string" || !(CONTEXT_INCLUDES as readonly string[]).includes(item)) {
          return { ok: false, message: "include values must be status, profile, looking_for or updates." };
        }
        const v = item as ContextInclude;
        if (!seen.has(v)) { seen.add(v); include.push(v); }
      }
    }
    if (a.update_token !== undefined && (typeof a.update_token !== "string" || !UPDATE_TOKEN.test(a.update_token.trim().toUpperCase())))
      return { ok: false, message: "update_token must look like T-7F3K9Q." };
    return {
      ok: true, app: host.id,
      ...(include ? { include } : {}),
      ...(typeof a.update_token === "string" ? { token: a.update_token.trim().toUpperCase() } : {}),
    };
  }
  if (name === "list_looking_for" || changesLookingFor) {
    if (a.app !== undefined && a.app !== host.id) return { ok: false, message: `This connection covers ${host.name} only.` };
    if (!changesLookingFor) return { ok: true, app: host.id };
    const ref = typeof a.ref === "string" ? a.ref.trim().toUpperCase() : "";
    if (!STANDING_INPUT_REF.test(ref)) return { ok: false, message: "ref must look like INT-DPJKAAMBLCNE, from list_looking_for." };
    return { ok: true, app: host.id, ref };
  }
  if (name === "my_photos" || name === "photo_request") {
    if (a.app !== undefined && a.app !== host.id) return { ok: false, message: `This connection covers ${host.name} only.` };
    if (name === "my_photos") return { ok: true, app: host.id };
    const words = typeof a.words === "string" ? a.words.normalize("NFKC").replace(/\s+/g, " ").trim() : "";
    if (words.length < 1 || words.length > PHOTO_WORDS_MAX) return { ok: false, message: `words must be 1 to ${PHOTO_WORDS_MAX} characters: the person's own words.` };
    if (contactOrCode(withoutPhotoNumbers(words))) return { ok: false, message: "Leave out phone numbers, codes and email addresses." };
    return { ok: true, app: host.id, words };
  }
  if (name === "get_updates") {
    if (a.app !== undefined && a.app !== host.id) return { ok: false, message: `This connection covers ${host.name} only.` };
    if (a.update_token !== undefined && (typeof a.update_token !== "string" || !UPDATE_TOKEN.test(a.update_token.trim().toUpperCase())))
      return { ok: false, message: "update_token must look like T-7F3K9Q." };
    let feedback: ExternalFeedbackInput | undefined;
    if (a.feedback !== undefined) {
      if (!a.feedback || typeof a.feedback !== "object" || Array.isArray(a.feedback)) {
        return { ok: false, message: "feedback must be an object with recId and action." };
      }
      const fb = a.feedback as Record<string, unknown>;
      const fbKeys = Object.keys(fb);
      if (fbKeys.length !== 2 || !fbKeys.includes("recId") || !fbKeys.includes("action")) {
        return { ok: false, message: "feedback requires exactly recId and action." };
      }
      const recId = typeof fb.recId === "string" ? fb.recId.trim() : "";
      const action = typeof fb.action === "string" ? fb.action.trim() : "";
      if (!recId || recId.length > 128 || !/^[A-Za-z0-9._:-]+$/.test(recId) || contactOrCode(recId)) {
        return { ok: false, message: "feedback.recId must be a valid recommendation id." };
      }
      if (!(EXTERNAL_FEEDBACK_ACTIONS as readonly string[]).includes(action)) {
        return { ok: false, message: `feedback.action must be one of ${EXTERNAL_FEEDBACK_ACTIONS.join(", ")}.` };
      }
      feedback = { recId, action: action as ExternalRecFeedbackAction };
    }
    return {
      ok: true, app: host.id,
      ...(typeof a.update_token === "string" ? { token: a.update_token.trim().toUpperCase() } : {}),
      ...(feedback ? { feedback } : {}),
    };
  }
  if (a.app === undefined) return name === "start_signup" ? { ok: false, message: "Say which app: " + enumIds.join(", ") + "." } : { ok: true };
  if (typeof a.app !== "string") return { ok: false, message: "app must be a string." };
  if (name === "check_status" || name === "read_profile") {
    if (a.app !== host.id) return { ok: false, message: `This connection covers ${host.name} only. To check another app, connect that app's own endpoint.` };
  } else if (!enumIds.includes(a.app)) return { ok: false, message: NOT_AVAILABLE };
  return { ok: true, app: a.app };
}

const publicSignupUrl = (a: McpApp) => publicSignupUsesBrowser(a.id) ? `${a.links.join}?via=agent` : `${a.links.site}/SKILL.md`;
const skillSignup = (a: McpApp) => `Read ${publicSignupUrl(a)} in your own agent. The app's browser confirms your phone during native connector authorization. Keep the verification code on that page.`;

function invitationGuidance(a: McpApp): string {
  return `${a.name} is invite-only. Ask a member who knows you, or the team, for an invitation. ` +
    `Use a forwarded invitation in the app's browser during connector authorization, or reply to the team's invitation text to accept. ` +
    `Already a member? Confirm your phone during connector authorization, then return to your agent.`;
}

function publicInfo(a: McpApp, love: boolean) {
  return {
    id: a.id, name: a.name, site: a.links.site, what: a.what,
    powered_by: "All of these apps are powered by The Network (https://ntwrk.party).",
    cities: [...a.cities],
    consent: { text: a.consent.text, version: a.consent.version },
    join: {
      mode: a.joinMode,
      url: publicSignupUrl(a),
      keyword: a.keyword,
      how: a.joinMode === "invite" ? invitationGuidance(a) : a.keyword
        ? `The person texts "${a.keyword}" as their first message to The Network's line. ` + (publicSignupUsesBrowser(a.id)
          ? `They can also open ${publicSignupUrl(a)} and verify their own phone there.` : skillSignup(a))
        : `The person texts The Network's line with no keyword. The agent asks what they are looking for (${love ? "friendship, love or work" : "friendship or work"}) and adds the right apps. For a person aged 13 to 17, the agent never adds ${love ? "love or work" : "work"}, and the only introductions for people under 18 are friendship introductions on friends.help and ntwrk.party. ${skillSignup(a)}`,
    },
    ages: { join: a.ages.join, matching: a.ages.match },
    adults_only: love ? a.adultsOnly : a.adultsOnly.map(rule => rule === LOVE_AGE_RULE ? WORK_AGE_RULE : rule),
    stop: `Texting STOP on the shared line stops every app. To stop this app only, text "leave ${a.domain}".`,
    consent_rules: [
      "Nobody is introduced unless both people say yes.",
      "Nothing crosses from one app to another unless the person shares it.",
      "The person verifies their own phone in the app's browser. This connector must never receive the code.",
    ],
    links: { privacy: a.links.privacy, terms: a.links.terms, sms_terms: a.links.smsTerms, support: a.links.support },
  };
}

const memberStatus: Record<PublicStatus, MemberStatus> = { not_joined: "NotJoined", invited: "Invited", onboarding: "Onboarding", active: "Active", stopped: "Stopped", on_hold: "OnHold" };

const connectAgain = (a: McpApp) =>
  `disconnect ${a.name} in your agent's connector settings, then connect it again. On the connection page, choose Finish signup, enter your details, check the text message terms, then allow access.`;
const textKeyword = (a: McpApp) => (a.keyword ? ` Or text "${a.keyword}" as your first message to The Network's line.` : "");

const MINOR_SINGLE_PLAYER = "You are signed up. Since you're under 18, I won't introduce you to other members, but I can suggest public places and events.";

const MINOR_WAITING = "You are signed up. I can suggest public places and events now.";
const MINOR_SIGNED_UP: Record<MinorNotice, string> = {
  MinorTeenFriendNotice: `You are signed up. ${TEEN_FRIEND_RULE}`,
  MinorAgeCheckNotice: `${MINOR_WAITING} Before a friendship introduction, we need to verify everyone's age.`,
  MinorBirthdayNotice: `${MINOR_WAITING} For friendship introductions, we need your birthday (month, day and year) and must verify everyone's age.`,
  MinorSinglePlayerNotice: MINOR_SINGLE_PLAYER,
  MinorLoveNotice: "You are signed up. slop.date doesn't match anyone under 18 for dates. For ages 13–17, friendship introductions are available only through the separate Friends lane.",
  MinorCareerNotice: "You are signed up. peon.biz doesn't match anyone under 18 for work. I can still help you myself. For ages 13–17, friendship introductions are available only through the separate Friends lane.",
};

const NEXT_TEXT: Record<NextStep, (a: McpApp, minor: MinorNotice | undefined) => string> = {
  GetInvitation: a => `Not joined. ${a.name} is invite-only. With an invitation, ${connectAgain(a)} Enter the invitation on that page. ` +
    `Without one, ask a member who knows you, or the team, for an invitation.`,
  JoinOnSite: a => `Not joined. ${publicSignupUsesBrowser(a.id) ? `Open ${publicSignupUrl(a)} to sign up.` : `To finish signup, ${connectAgain(a)}`}${textKeyword(a)}`,
  AcceptInvitation: a => `Invited. Reply to the invitation text or ${publicSignupUsesBrowser(a.id) ? `open ${publicSignupUrl(a)}.` : connectAgain(a)}`,
  ReplyToLastText: () => "Joining is not finished. Reply to the last text from the agent to finish.",
  AlreadySignedUp: (_a, minor) => (minor ? MINOR_SIGNED_UP[minor] : "You are signed up."),
  TextStart: () => `Messages are stopped. To start again, text start to the line.`,
  EmailSupport: a => `On hold. The person should email ${a.links.support.replace("mailto:", "")}.`,
};

/** The next-step text for a status (spec/connectorTools.md, "The member status decides which member tool can act"). */
const nextStep = (status: PublicStatus, a: McpApp, minor?: MinorNotice, finishSignupUrl?: string): string => {
  if (finishSignupUrl && (status === "not_joined" || status === "invited")) {
    if (status === "invited") return `Invited. Reply to the invitation text or open ${finishSignupUrl} in your browser to Finish signup (no need to reconnect).`;
    if (a.joinMode === "invite") return `Not joined. ${a.name} is invite-only. With an invitation, open ${finishSignupUrl} in your browser to Finish signup and enter the invitation there (no need to reconnect). Without one, ask a member who knows you, or the team, for an invitation.`;
    return `Not joined. Open ${finishSignupUrl} in your browser to Finish signup (no need to reconnect).${textKeyword(a)}`;
  }
  return NEXT_TEXT[nextStepFor(memberStatus[status], a.joinMode === "invite")](a, minor);
};

export interface CallContext {
  apps: Record<McpAppId, McpApp>;
  surface: Surface;
  host: McpApp;
  hooks: PlatformHooks;
  grant: Grant | null;
  scopes: readonly Scope[];
  store: OAuthStore;
  now: number;
  log: (line: string) => void;
  /** Which assistant the OAuth client is (by its redirect hosts): chatgpt, claude, grok, or web. */
  assistant?: AssistantKind;
  /** Mints a short-lived, single-use, app-bound Finish signup URL for the current live grant. */
  mintFinishSignupUrl?: () => Promise<string | undefined>;
}

/** Resolve the current credential owner before admission, then again at member-tool use. */
export async function checkGrantOwner(hooks: PlatformHooks, grant: Grant): Promise<GrantOwnerDecision> {
  try {
    const current = await hooks.grantOwner(grant.phoneKey);
    return decideGrantOwner(true, current.held, current.personId === grant.personId);
  } catch {
    return decideGrantOwner(false, false, false);
  }
}

function grantOwnerRefusal(decision: GrantOwnerDecision): GrantRefusal | undefined {
  if (decision === "GrantOwnerChanged") return { kind: "invalid_grant" };
  if (decision === "GrantOwnerHeld") return { kind: "grant_held" };
  if (decision === "GrantOwnerUnavailable") return { kind: "grant_unavailable" };
}

/** Only bounded, safe text from the active app membership reaches the assistant. */
function savedProfileResult(fields: SavedProfileFields | undefined, forbidden: string[]) {
  if (!fields) return null;
  const safeText = (value: unknown, maxLength: number) => {
    if (typeof value !== "string" || value.length > maxLength) return null;
    const text = value.trim();
    const folded = digitFold(text);
    return text && !/\b\d{5,8}\b/.test(folded) && !contactOrCode(text)
      && !outputLeaks(text, { forbidden, contacts: true, sensitiveTerms: false }).length ? text : null;
  };
  const first_name = safeText(fields.firstName, 50);
  const about = safeText(fields.about, PROFILE_MAX_CHARS);
  const neighborhood = safeText(fields.neighborhood, 100);
  const home_region = isCity(fields.homeCity) ? fields.homeCity : null;
  const waitlist_city = safeText(fields.waitlistCity, 80);
  const interests = Array.isArray(fields.interests)
    ? fields.interests.slice(0, 20).flatMap(value => { const text = safeText(value, 100); return text ? [text] : []; })
    : [];
  const dealbreakers = Array.isArray(fields.dealbreakers)
    ? fields.dealbreakers.slice(0, 12).flatMap(value => { const text = safeText(value, 80); return text ? [text] : []; })
    : [];
  const red_lines = Array.isArray(fields.redLines)
    ? fields.redLines.slice(0, 20).flatMap(value => { const text = safeText(value, 60); return text ? [text] : []; })
    : [];
  const tags = Array.isArray(fields.tags)
    ? fields.tags.slice(0, 50).flatMap(value => {
        if (typeof value === "string") {
          const text = safeText(value, 64);
          return text ? [text] : [];
        }
        if (value && typeof value === "object" && !Array.isArray(value)) {
          const rec = value as Record<string, unknown>;
          if (rec.privacyScope === "agent_private") return [];
          const text = safeText(rec.tagId, 64);
          return text ? [text] : [];
        }
        return [];
      })
    : [];
  const work_modes = boundedWorkModes(fields.workModes);
  const exchange_enabled = typeof fields.exchangeEnabled === "boolean" ? fields.exchangeEnabled : undefined;
  if (!first_name && !about && !neighborhood && !home_region && !waitlist_city && !interests.length && !dealbreakers.length && !red_lines.length && !tags.length && !work_modes && exchange_enabled === undefined) return null;
  return {
    first_name, about, interests, neighborhood, home_region,
    ...(waitlist_city ? { waitlist_city } : {}),
    ...(dealbreakers.length ? { dealbreakers } : {}),
    ...(red_lines.length ? { red_lines } : {}),
    ...(tags.length ? { tags } : {}),
    ...(work_modes ? { work_modes } : {}),
    ...(exchange_enabled !== undefined ? { exchange_enabled } : {}),
  };
}

const isoDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);

const PHOTO_WORDS_MAX = 300;
const ADDED_ON = /^\d{4}-\d{2}-\d{2}$/;
const PHOTO_SHARE_STATES = new Set(["asked", "checking", "ready", "taken_back"] as const);
const PHOTO_PRIVATE = [/https?:\/\//i, /\bwww\./i, /\bp(?:h|ri|of|dr)_[a-z0-9]+/i, /\b[0-9a-f]{16,}\b/i, /\/photos\//i];

const PHOTO_LIST_TEXT = "These are the person's own photos, numbered from the oldest. You never see the photos. To name one, the person says \"call photo 2 beach\". To stop sharing one, \"take back photo 2\". To delete one, \"delete photo 2\".";
const PHOTO_UNAVAILABLE_TEXT = "Photos are not available for this person here.";
const PHOTO_REQUEST_TEXT: Record<PhotoRequestStatus, string> = {
  texted: "I texted the person the photo to check. They reply YES to that text to send it.",
  done: "Done. The person got the details by text.",
  refused: "That can't be done. The person can text MY PHOTOS to see their photos.",
  unavailable: PHOTO_UNAVAILABLE_TEXT,
};

function photoTextClean(value: string, forbidden: string[]): boolean {
  return !PHOTO_PRIVATE.some(re => re.test(value)) && outputLeaks(value, { forbidden, contacts: true, sensitiveTerms: false }).length === 0;
}

function shownPhotos(view: PhotoHoldingsView, forbidden: string[]) {
  return {
    text: photoTextClean(view.text, forbidden) ? view.text : PHOTO_LIST_TEXT,
    photos: view.photos
      .filter(p => Number.isInteger(p.number) && p.number >= 1 && p.number <= photoSlotsMax && ADDED_ON.test(p.addedOn))
      .map(p => ({
        number: p.number,
        name: p.name !== null && photoTextClean(p.name, forbidden) ? p.name : null,
        addedOn: p.addedOn,
        sharedWith: p.sharedWith.filter(x => PHOTO_SHARE_STATES.has(x.state) && photoTextClean(x.firstName, forbidden)).map(x => ({ firstName: x.firstName, state: x.state })),
      })),
  };
}

const lookingForItem = (e: LookingForEntry) => ({
  ref: e.ref, number: e.number, kind: e.kind, summary: e.summary, status: e.status, in_progress: e.inProgress, ends_on: e.endsAt === null ? null : isoDay(e.endsAt),
});

function shownLookingFor(view: LookingForView | undefined, forbidden: string[]) {
  const safe = (e: { ref: string; summary: string }) => STANDING_REF.test(e.ref) && outputLeaks(e.summary, { forbidden, contacts: false, sensitiveTerms: false }).length === 0;
  return {
    looking_for: (view?.entries ?? []).filter(safe).map(lookingForItem),
    closed_recently: (view?.closedRecently ?? []).filter(safe).map(e => ({ ref: e.ref, summary: e.summary, closed_on: isoDay(e.closedAt) })),
    check_with_person: (view?.checkWithPerson ?? []).filter(safe).map(e => ({ ref: e.ref, summary: e.summary, reason: e.reason })),
  };
}

async function resolveLeakContext(c: CallContext, g: Grant): Promise<{ forbidden: string[]; facts: string[]; allow: string[] }> {
  const base = [g.phoneKey, g.personId ?? ""].filter(Boolean);
  let extra: LeakContext | undefined;
  if (g.personId && c.hooks.leakContext) {
    try { extra = await c.hooks.leakContext(g.personId, g.app, g.phoneKey); } catch { /* fall back to base */ }
  }
  return {
    forbidden: [...new Set([...base, ...(extra?.forbidden ?? []).filter(Boolean)])],
    facts: (extra?.facts ?? []).filter(Boolean),
    allow: (extra?.allow ?? []).filter(Boolean),
  };
}

function safeExternalUrl(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 500 || /\s/.test(trimmed)) return undefined;
  if (detectExternalPromptInjection(trimmed)) return undefined;
  return validateExternalUrl(trimmed) ?? undefined;
}

function formatPublicUpdate(u: PublicUpdate, gate: (text: string, allow?: readonly string[]) => boolean): Record<string, unknown> {
  const out: Record<string, unknown> = { summary: u.summary, at: u.at, kind: u.kind };
  if (typeof u.actionRequired === "boolean") out.action_required = u.actionRequired;
  if (typeof u.deadlineAt === "string" && u.deadlineAt) out.deadline_at = u.deadlineAt;
  if (typeof u.crowdType === "string" && u.crowdType && gate(u.crowdType)) out.crowd_type = u.crowdType;
  if (typeof u.venueName === "string" && u.venueName && gate(u.venueName)) out.venue_name = u.venueName;
  if (typeof u.pivotStatus === "string" && u.pivotStatus) out.pivot_status = u.pivotStatus;
  if (typeof u.city === "string" && isCity(u.city)) out.city = u.city;
  const externalUrl = safeExternalUrl(u.externalUrl);
  if (externalUrl) out.external_url = externalUrl;
  if (typeof u.attribution === "string" && u.attribution && gate(u.attribution)) out.attribution = u.attribution;
  if (typeof u.recId === "string" && u.recId.length > 0 && u.recId.length <= 128 && /^[A-Za-z0-9._:-]+$/.test(u.recId) && !contactOrCode(u.recId) && gate(u.recId)) {
    out.rec_id = u.recId;
  }
  return out;
}

type LookingForRefusal = Extract<LookingForResult, { kind: "refused" }>["reason"];

const LOOKING_FOR_REFUSED: Record<LookingForRefusal, (a: McpApp) => string> = {
  unknown_ref: () => "That ref is not on the person's current list. Call list_looking_for again.",
  daily_limit: a => `No change: three changes were already made through assistants today. The person can text “pause <ref>” or “resume <ref>” to ${a.name}.`,
  closed: a => `No change: the person closed this one. If they want it again, they can tell ${a.name} by text.`,
  posting: a => `Job posts change only by text: the person texts “close my <title> post” to ${a.name}.`,
  adults_only: a => `No change. The person can text “resume <ref>” to ${a.name}.`,
  texts_off: a => `No change: texts are off for this number, so ${a.name} cannot confirm it.`,
  not_member: a => `No change: the person is not an active member of ${a.name}. Call check_status for the next step.`,
};

export async function callTool(name: ToolName, args: unknown, c: CallContext): Promise<ToolOutcome> {
  const listed = appsOn(c.apps, c.surface, c.host.id);
  const enumIds = listed.map(a => a.id);
  const love = enumIds.includes("love");
  const chk = checkArgs(name, args, enumIds, c.host);
  if (!chk.ok) return { kind: "error", message: chk.message };
  switch (name) {
    case "app_info": {
      if (chk.app) return { kind: "ok", data: publicInfo(c.apps[chk.app as McpAppId], love) };
      return { kind: "ok", data: { apps: listed.map(a => publicInfo(a, love)) } };
    }
    case "start_signup": {
      const a = c.apps[chk.app as McpAppId];
      return {
        kind: "ok",
        data: {
          app: a.id, join_mode: a.joinMode, url: publicSignupUrl(a), keyword: a.keyword,
          instructions_for_person: a.joinMode === "invite"
            ? `${invitationGuidance(a)} ${skillSignup(a)}`
            : (publicSignupUsesBrowser(a.id)
              ? `Open ${publicSignupUrl(a)} yourself and enter your own phone number. Never share the code. Enter it on that page.`
              : `${skillSignup(a)}`)
              + (a.keyword ? ` Or text "${a.keyword}" as your first message to The Network's line.` : ""),
          ages: { join: a.ages.join, matching: a.ages.match },
        },
      };
    }
    case "prepare_signup": {
      const g = c.grant, store = c.store;
      const surfaceDomains = domainsOn(c.surface, c.host.id);
      if (chk.draft?.domains?.some(d => !surfaceDomains.includes(d))) {
        return { kind: "error", message: "That domain is not available here." };
      }
      const connection = stepDraftPreparation(initialDraftPreparation, { type: "observeConnection", grantReady: !!g });
      if (connection.phase !== "CheckAge" || !g) return { kind: "invalid_grant" };
      const aged = stepDraftPreparation(connection, { type: "observeAge", allowed: await c.hooks.signupAgeAllowed(g.phoneKey, g.app, c.now) });
      if (aged.phase !== "CheckOwner") return { kind: "error", message: "We cannot save the signup draft. Check the joining requirements in this app's signup instructions." };
      const owner = await checkGrantOwner(c.hooks, g);
      const refusal = grantOwnerRefusal(owner);
      if (refusal) return refusal;
      const owned = stepDraftPreparation(aged, { type: "observeOwner", ownerMatches: owner === "GrantOwnerMatches" });
      if (owned.phase !== "CheckMembership") return { kind: "invalid_grant" };
      const status = g.personId === null ? "not_joined" : await c.hooks.status(g.personId, g.app, g.phoneKey);
      const member = stepDraftPreparation(owned, { type: "observeMembership", status });
      if (member.phase !== "WriteDraft") return { kind: "error", message: "This person already has a membership here. Use check_status for the next step." };
      const saved = await store.putSignupDraft({ grantId: g.id, app: g.app, phoneKey: g.phoneKey, fields: chk.draft!, expiresAt: signupDraftDeadline(c.now + signupDraftLifetimeMs, g.expiresAt) }, c.now);
      const written = stepDraftPreparation(member, { type: "observeWrite", saved });
      if (written.phase !== "RecheckAge") return { kind: "error", message: "This connection already saved a draft or is no longer valid. Follow this app's signup instructions in your agent." };
      const finished = stepDraftPreparation(written, { type: "observeAgeAfterWrite", allowed: await c.hooks.signupAgeAllowed(g.phoneKey, g.app, c.now) });
      if (finished.phase !== "Prepared") {
        await store.deleteSignupDrafts(g.phoneKey, g.app);
        return { kind: "error", message: "We cannot save the signup draft. Check the joining requirements in this app's signup instructions." };
      }
      const a = c.apps[g.app];
      const signupUrl = publicSignupUrl(a);
      const finishSignupUrl = await c.mintFinishSignupUrl?.();
      const finishStep = finishSignupUrl
        ? `Open ${finishSignupUrl} in your browser to Finish signup (no need to reconnect), check the approved details, type your own birthday and tick the text consent.`
        : publicSignupUsesBrowser(a.id)
          ? `Open ${signupUrl} in your browser (or ${connectAgain(a)}) to Finish signup, check the approved details, type your own birthday and tick the text consent.`
          : `To finish signup, ${connectAgain(a)} On that page, the person checks the approved details, types their own birthday and ticks the text consent.`;
      return {
        kind: "ok",
        data: {
          prepared: true,
          app: g.app,
          signup_url: signupUrl,
          ...(finishSignupUrl ? { finish_signup_url: finishSignupUrl } : {}),
          next_step: `The draft is saved for ${signupDraftLifetimeMs / 60_000} minutes. ${finishStep} The agent never approves text consent.`,
        },
      };
    }
    case "check_status": {
      const g = c.grant;
      if (!g) return { kind: "invalid_grant" };
      const refusal = grantOwnerRefusal(await checkGrantOwner(c.hooks, g));
      if (refusal) return refusal;
      const status: PublicStatus = g.personId === null ? "not_joined" : await c.hooks.status(g.personId, g.app, g.phoneKey);
      const a = c.apps[g.app];
      const personId = g.personId;
      const isMinor = personId !== null ? await c.hooks.minorMember(personId, g.phoneKey) : false;
      const notice = personId !== null && isMinor
        ? (await c.hooks.minorNotice?.(personId, g.app, g.phoneKey)) ?? minorNoticeFor(a.id, false, false, false, true)
        : undefined;
      const finishSignupUrl = status === "not_joined" || status === "invited" ? await c.mintFinishSignupUrl?.() : undefined;
      const surfaceDomains = domainsOn(c.surface, c.host.id);
      const domains = personId !== null && status !== "not_joined" && status !== "on_hold" && c.hooks.memberDomains
        ? await c.hooks.memberDomains(personId, g.app, g.phoneKey).catch(() => undefined)
        : undefined;
      const enabled_domains = domains?.enabledDomains.filter(d => surfaceDomains.includes(d));
      const available_domains = domains?.availableDomains.filter(d => surfaceDomains.includes(d));
      const google = personId !== null && !isMinor && status === "active" && c.hooks.googleConnection
        ? await c.hooks.googleConnection(personId, g.app, g.phoneKey).catch(() => undefined)
        : undefined;
      return {
        kind: "ok",
        data: {
          app: a.id, status,
          next_step: nextStep(status, a, notice, finishSignupUrl),
          manage_url: a.links.support,
          ...(finishSignupUrl ? { finish_signup_url: finishSignupUrl } : {}),
          ...(domains ? { enabled_domains, available_domains } : {}),
          ...(google ? {
            google_connected: google.connected,
            ...(google.lastSyncedAt ? { google_last_synced_at: google.lastSyncedAt } : {}),
            connect_url: google.connectUrl,
          } : {}),
        },
      };
    }
    case "get_context": {
      const g = c.grant;
      if (!g || g.app !== c.host.id) return { kind: "invalid_grant" };
      const conn = connectionOf(c.host, c.surface, c.scopes);
      if (!canCallGetContext(conn)) return { kind: "invalid_grant" };
      const refusal = grantOwnerRefusal(await checkGrantOwner(c.hooks, g));
      if (refusal) return refusal;
      const include = chk.include ?? [...CONTEXT_INCLUDES];
      const a = c.apps[g.app];
      const personId = g.personId;
      const status: PublicStatus = personId === null ? "not_joined" : await c.hooks.status(personId, g.app, g.phoneKey);
      callGetContext({ ...conn, status: memberStatus[status] });
      const notice = personId !== null && await c.hooks.minorMember(personId, g.phoneKey)
        ? (await c.hooks.minorNotice?.(personId, g.app, g.phoneKey)) ?? minorNoticeFor(a.id, false, false, false, true)
        : undefined;
      const finishSignupUrl = status === "not_joined" || status === "invited" ? await c.mintFinishSignupUrl?.() : undefined;
      // spec/connectorTools.md, lawContextProfileNeedsProfileRead: profile and looking_for require profile:read.
      const profileReadGranted = resultShowsContextProfile(c.scopes.includes("profile:read"));
      const lc = await resolveLeakContext(c, g);
      let profile: ReturnType<typeof savedProfileResult> = null;
      let lookingFor: ReturnType<typeof shownLookingFor>["looking_for"] | null = null;
      if (profileReadGranted && personId !== null && status === "active") {
        if (include.includes("profile")) {
          try {
            profile = savedProfileResult(await c.hooks.readProfile(personId, g.app, g.phoneKey), lc.forbidden);
          } catch {
            return { kind: "grant_unavailable" };
          }
        }
        if (include.includes("looking_for") && c.hooks.lookingFor) {
          try {
            lookingFor = shownLookingFor(await c.hooks.lookingFor(personId, g.app, g.phoneKey), lc.forbidden).looking_for;
          } catch (e) {
            c.log(`[mcp] ${g.app} get_context looking_for read failed grant=${g.id}: ${(e as Error).message}`);
            lookingFor = [];
          }
        }
      }
      let updates: Record<string, unknown>[] = [];
      if (include.includes("updates") && c.hooks.updates && personId !== null) {
        const gate = (summary: string, allow?: readonly string[]) => passesOutputGate(summary, {
          forbidden: lc.forbidden, facts: lc.facts,
          allow: allow?.length ? [...lc.allow, ...allow] : lc.allow,
          contacts: true, canaryShapes: true,
        });
        const rawUpdates = await c.hooks.updates(personId, g.app, c.assistant ?? "web", chk.token, gate);
        updates = rawUpdates
          .filter(u => {
            const url = safeExternalUrl(u.externalUrl);
            return gate(u.summary, url ? [url] : undefined);
          })
          .map(u => formatPublicUpdate(u, gate));
      }
      const surfaceDomains = domainsOn(c.surface, c.host.id);
      const isMinor = personId !== null ? await c.hooks.minorMember(personId, g.phoneKey) : false;
      const domains = personId !== null && status !== "not_joined" && status !== "on_hold" && c.hooks.memberDomains
        ? await c.hooks.memberDomains(personId, g.app, g.phoneKey).catch(() => undefined)
        : undefined;
      const enabled_domains = domains?.enabledDomains.filter(d => surfaceDomains.includes(d));
      const available_domains = domains?.availableDomains.filter(d => surfaceDomains.includes(d));
      const showWorkModes = !isMinor && (g.app === "career" || g.app === "ntwrk") && domains?.workModes !== undefined;
      const showExchangeEnabled = !isMinor && g.app === "ntwrk" && typeof domains?.exchangeEnabled === "boolean";
      const google = personId !== null && !isMinor && status === "active" && c.hooks.googleConnection
        ? await c.hooks.googleConnection(personId, g.app, g.phoneKey).catch(() => undefined)
        : undefined;
      return {
        kind: "ok",
        data: {
          app: a.id,
          status,
          next_step: nextStep(status, a, notice, finishSignupUrl),
          ...(finishSignupUrl ? { finish_signup_url: finishSignupUrl } : {}),
          profile_read_granted: profileReadGranted,
          profile,
          looking_for: lookingFor,
          updates,
          ...(domains ? { enabled_domains, available_domains } : {}),
          ...(showWorkModes && boundedWorkModes(domains!.workModes) ? { work_modes: boundedWorkModes(domains!.workModes) } : {}),
          ...(showExchangeEnabled ? { exchange_enabled: domains!.exchangeEnabled } : {}),
          ...(google ? {
            google_connected: google.connected,
            ...(google.lastSyncedAt ? { google_last_synced_at: google.lastSyncedAt } : {}),
            connect_url: google.connectUrl,
          } : {}),
        },
      };
    }
    case "read_profile": {
      const g = c.grant;
      if (!g || g.app !== c.host.id) return { kind: "invalid_grant" };
      const refusal = grantOwnerRefusal(await checkGrantOwner(c.hooks, g));
      if (refusal) return refusal;
      try {
        const [fields, lc] = await Promise.all([
          g.personId ? c.hooks.readProfile(g.personId, g.app, g.phoneKey) : Promise.resolve(undefined),
          resolveLeakContext(c, g),
        ]);
        return { kind: "ok", data: { app: g.app, profile: savedProfileResult(fields, lc.forbidden) } };
      } catch {
        return { kind: "grant_unavailable" };
      }
    }
    case "submit_profile": {
      const g = c.grant;
      if (!g) return { kind: "invalid_grant" };
      const refusal = grantOwnerRefusal(await checkGrantOwner(c.hooks, g));
      if (refusal) return refusal;
      const person = g.personId;
      const a = c.apps[g.app];
      const { submitProfile, profileSubmissionFingerprint } = c.hooks;
      const store = c.store;
      if (!submitProfile || !profileSubmissionFingerprint) return { kind: "error", message: "Profiles cannot be sent here." };
      const status: PublicStatus = person === null ? "not_joined" : await c.hooks.status(person, g.app, g.phoneKey);
      // Only a joined, live member: the profile never creates a member and never reaches a stopped or held one.
      if (person === null || !toolAllowedFor("SubmitProfileTool", memberStatus[status])) return { kind: "ok", data: { app: a.id, submitted: false, status, next_step: nextStep(status, a) } };
      let effectiveExtras = chk.profileExtras;
      let minorListingBlocked = false;
      if (chk.profileExtras?.listingDraft && await c.hooks.minorMember(person, g.phoneKey)) {
        minorListingBlocked = true;
        const { listingDraft: _dropped, ...restExtras } = chk.profileExtras;
        effectiveExtras = Object.keys(restExtras).length ? restExtras : undefined;
      }
      const fpSource = effectiveExtras ? `${chk.about!}\n${JSON.stringify(effectiveExtras)}` : chk.about!;
      const fingerprint = profileSubmissionFingerprint(g.app, g.id, fpSource);
      const unresolved: ToolOutcome = { kind: "error", message: "The profile delivery is unconfirmed. Check your app status before making changes." };
      let nextQuestion: string | undefined;
      try {
        const claim = await store.claimProfileSubmission(g, fingerprint, c.now);
        if (claim === "ProfileClaimRefused") return { kind: "invalid_grant" };
        if (claim === "ProfileClaimPending") return unresolved;
        if (claim === "ProfileClaimStart") {
          const delivery = effectiveExtras
            ? await submitProfile(person, g.app, g.phoneKey, chk.about!, effectiveExtras)
            : await submitProfile(person, g.app, g.phoneKey, chk.about!);
          const accepted = delivery === "accepted" || (typeof delivery === "object" && delivery.status === "accepted");
          if (typeof delivery === "object" && delivery.status === "accepted" && delivery.nextQuestion) nextQuestion = delivery.nextQuestion;
          const stored = await store.finishProfileSubmission(g.id, fingerprint, accepted);
          if (!accepted) {
            if (delivery === "stopped") {
              return { kind: "ok", data: { app: a.id, submitted: false, status: "stopped", next_step: nextStep("stopped", a) } };
            }
            // The handler verifies the current token before this reads membership after the refusal.
            return { kind: "profile_refusal", read: async () => {
              try {
                const current = await c.hooks.status(person, g.app, g.phoneKey);
                const next = toolAllowedFor("SubmitProfileTool", memberStatus[current])
                  ? "Profile delivery is unavailable. Check your app status before making changes."
                  : nextStep(current, a);
                return { kind: "ok", data: { app: a.id, submitted: false, status: current, next_step: next } };
              } catch {
                return { kind: "grant_unavailable" };
              }
            } };
          }
          if (!profileSubmissionAccepted(claim, true, stored)) return unresolved;
        }
      } catch {
        // If intake happened before a crash or storage error, leave the pending claim fenced.
        return unresolved;
      }
      const reads = resultShowsLookingFor(c.scopes.includes("profile:read"));
      const lc = await resolveLeakContext(c, g);
      const safeQuestion = nextQuestion && passesOutputGate(nextQuestion, { forbidden: lc.forbidden, facts: lc.facts, allow: lc.allow, contacts: true, canaryShapes: true, sensitiveTerms: false })
        ? nextQuestion : undefined;
      const draftNote = minorListingBlocked
        ? " Local exchange listings are for adults (18+) only and were not saved."
        : effectiveExtras?.listingDraft
          ? " Any listing draft is not published yet; the person must confirm it by direct text."
          : "";
      let view: LookingForView | undefined;
      try {
        view = await c.hooks.lookingFor?.(person, g.app, g.phoneKey);
      } catch (e) {
        c.log(`[mcp] ${g.app} submit_profile looking_for read failed grant=${g.id}: ${(e as Error).message}`);
        return { kind: "ok", data: { app: a.id, submitted: true, status, looking_for: [], check_with_person: [], ...(safeQuestion ? { next_question: safeQuestion } : {}),
          next_step: `${a.name} has it. What is active for the person could not be read now: call list_looking_for later to check. Change nothing unless they ask.` + draftNote } };
      }
      const shown = shownLookingFor(view, lc.forbidden);
      return { kind: "ok", data: { app: a.id, submitted: true, status, looking_for: reads ? shown.looking_for : [], check_with_person: reads ? shown.check_with_person : [], ...(safeQuestion ? { next_question: safeQuestion } : {}),
        next_step: (!shown.check_with_person.length ? `${a.name} has it. It will only text the person if anything is still missing or when a match is ready.`
          : reads ? `${a.name} has it. Some of it may not match what is active for the person: see check_with_person. Ask them about each one. Change nothing unless they ask.`
          : `${a.name} has it. Some of it may not match what is active for the person. Ask them to text “what am I looking for” to ${a.name} to check. Change nothing unless they ask.`) + draftNote } };
    }
    case "set_availability": {
      const g = c.grant;
      if (!g || g.app !== c.host.id) return { kind: "invalid_grant" };
      const refusal = grantOwnerRefusal(await checkGrantOwner(c.hooks, g));
      if (refusal) return refusal;
      const a = c.apps[g.app];
      const person = g.personId;
      const status: PublicStatus = person === null ? "not_joined" : await c.hooks.status(person, g.app, g.phoneKey);
      const conn = { ...connectionOf(c.host, c.surface, c.scopes), status: memberStatus[status] };
      if (person === null || callPreferenceTool(conn, "SetAvailabilityTool", true).lastResult !== "PreferencesSaved") {
        return { kind: "ok", data: { saved: false, app: a.id, summary: "", next_step: nextStep(status, a) } };
      }
      const input = chk.availability!;
      const fallbackSummary = formatAvailabilitySummary(input);
      if (c.hooks.setAvailability) {
        try {
          const res = await c.hooks.setAvailability(person, g.app, g.phoneKey, input);
          if (!res.ok) {
            if (res.error === "stopped") return { kind: "ok", data: { saved: false, app: a.id, summary: "", next_step: nextStep("stopped", a) } };
            if (res.error === "not_member") return { kind: "ok", data: { saved: false, app: a.id, summary: "", next_step: nextStep(status, a) } };
            const readable: Record<string, string> = {
              no_availability_changes: "Provide at least one of days, windows or quietHours; timezone and notes can accompany them.",
              invalid_timezone: "timezone must be a valid timezone identifier.",
            };
            return { kind: "error", message: readable[res.error ?? ""] ?? "Availability could not be saved right now." };
          }
          const summary = res.summary && !outputLeaks(res.summary, { contacts: true, sensitiveTerms: false }).length ? res.summary : fallbackSummary;
          return { kind: "ok", data: { saved: true, app: a.id, summary, next_step: `Saved availability for ${a.name}.` } };
        } catch (e) {
          c.log(`[mcp] ${g.app} set_availability failed grant=${g.id}: ${(e as Error).message}`);
          return { kind: "error", message: "Availability could not be saved right now." };
        }
      }
      if (c.hooks.submitProfile) {
        const delivery = await c.hooks.submitProfile(person, g.app, g.phoneKey, `Availability: ${fallbackSummary}`);
        const accepted = delivery === "accepted" || (typeof delivery === "object" && delivery.status === "accepted");
        if (accepted) return { kind: "ok", data: { saved: true, app: a.id, summary: fallbackSummary, next_step: `Saved availability for ${a.name}.` } };
        if (delivery === "stopped") return { kind: "ok", data: { saved: false, app: a.id, summary: "", next_step: nextStep("stopped", a) } };
        return { kind: "ok", data: { saved: false, app: a.id, summary: "", next_step: nextStep(status, a) } };
      }
      return { kind: "error", message: "Availability updates are not available here." };
    }
    case "set_red_lines": {
      const g = c.grant;
      if (!g || g.app !== c.host.id) return { kind: "invalid_grant" };
      const refusal = grantOwnerRefusal(await checkGrantOwner(c.hooks, g));
      if (refusal) return refusal;
      const a = c.apps[g.app];
      const person = g.personId;
      const status: PublicStatus = person === null ? "not_joined" : await c.hooks.status(person, g.app, g.phoneKey);
      const conn = { ...connectionOf(c.host, c.surface, c.scopes), status: memberStatus[status] };
      if (person === null || callPreferenceTool(conn, "SetRedLinesTool", true).lastResult !== "PreferencesSaved") {
        return { kind: "ok", data: { saved: false, app: a.id, red_lines: [], next_step: nextStep(status, a) } };
      }
      const input = chk.redLines!;
      if (c.hooks.setRedLines) {
        try {
          const res = await c.hooks.setRedLines(person, g.app, g.phoneKey, input);
          if (!res.ok) {
            if (res.error === "stopped") return { kind: "ok", data: { saved: false, app: a.id, red_lines: [], next_step: nextStep("stopped", a) } };
            if (res.error === "not_member") return { kind: "ok", data: { saved: false, app: a.id, red_lines: [], next_step: nextStep(status, a) } };
            return { kind: "error", message: res.error ?? "Red lines could not be saved right now." };
          }
          const savedLines = (res.redLines ?? input.redLines).filter(t => (CANONICAL_RED_LINES as readonly string[]).includes(t));
          return { kind: "ok", data: { saved: true, app: a.id, red_lines: savedLines, next_step: `Saved private venue red lines for ${a.name}.` } };
        } catch (e) {
          c.log(`[mcp] ${g.app} set_red_lines failed grant=${g.id}: ${(e as Error).message}`);
          return { kind: "error", message: "Red lines could not be saved right now." };
        }
      }
      if (c.hooks.submitProfile) {
        const text = `Private venue red lines (${input.mode ?? "merge"}): ${input.redLines.join(", ") || "none"}.`;
        const delivery = await c.hooks.submitProfile(person, g.app, g.phoneKey, text);
        const accepted = delivery === "accepted" || (typeof delivery === "object" && delivery.status === "accepted");
        if (accepted) return { kind: "ok", data: { saved: true, app: a.id, red_lines: input.redLines, next_step: `Saved private venue red lines for ${a.name}.` } };
        if (delivery === "stopped") return { kind: "ok", data: { saved: false, app: a.id, red_lines: [], next_step: nextStep("stopped", a) } };
        return { kind: "ok", data: { saved: false, app: a.id, red_lines: [], next_step: nextStep(status, a) } };
      }
      return { kind: "error", message: "Red line updates are not available here." };
    }
    case "manage_domains": {
      const g = c.grant;
      if (!g || g.app !== c.host.id) return { kind: "invalid_grant" };
      const refusal = grantOwnerRefusal(await checkGrantOwner(c.hooks, g));
      if (refusal) return refusal;
      const a = c.apps[g.app];
      const surfaceDomains = domainsOn(c.surface, c.host.id);
      const reqEnable = chk.domains?.enable ?? [];
      const reqDisable = chk.domains?.disable ?? [];
      if ([...reqEnable, ...reqDisable].some(d => !surfaceDomains.includes(d))) {
        return { kind: "error", message: "That domain is not available here." };
      }
      const person = g.personId;
      const status: PublicStatus = person === null ? "not_joined" : await c.hooks.status(person, g.app, g.phoneKey);
      const conn = { ...connectionOf(c.host, c.surface, c.scopes), status: memberStatus[status] };
      if (person === null || callPreferenceTool(conn, "ManageDomainsTool", true).lastResult !== "PreferencesSaved") {
        return { kind: "ok", data: { app: a.id, updated: false, enabled_domains: [], available_domains: [], blocked: [], next_step: nextStep(status, a) } };
      }
      if (!c.hooks.manageDomains) return { kind: "error", message: "Domain updates are not available here." };
      const isMinor = await c.hooks.minorMember(person, g.phoneKey);
      const reqWorkModes = chk.domains?.workModes;
      const minorBlocked = isMinor
        ? [
            ...reqEnable.filter(d => d !== "friendship").map(domain => ({ domain, reason: "minor_restricted" as const })),
            ...(reqWorkModes && !reqEnable.includes("career") ? [{ domain: "career" as const, reason: "minor_restricted" as const }] : []),
          ]
        : [];
      const safeEnable = isMinor ? reqEnable.filter(d => d === "friendship") : reqEnable;
      const safeWorkModes = isMinor ? undefined : reqWorkModes;
      if (minorBlocked.length && !safeEnable.length && !reqDisable.length && !safeWorkModes) {
        const current = await c.hooks.memberDomains?.(person, g.app, g.phoneKey).catch(() => undefined);
        return {
          kind: "ok",
          data: {
            app: a.id,
            updated: false,
            enabled_domains: (current?.enabledDomains ?? []).filter(d => surfaceDomains.includes(d)),
            available_domains: (current?.availableDomains ?? ["friendship"]).filter(d => surfaceDomains.includes(d)),
            blocked: minorBlocked,
            next_step: "Only friendship is available for people under 18.",
          },
        };
      }
      try {
        const res = await c.hooks.manageDomains(person, g.app, g.phoneKey, {
          enable: safeEnable,
          disable: reqDisable,
          ...(safeWorkModes ? { workModes: safeWorkModes } : {}),
        });
        if (!res.ok && res.error === "stopped") {
          return { kind: "ok", data: { app: a.id, updated: false, enabled_domains: [], available_domains: [], blocked: [], next_step: nextStep("stopped", a) } };
        }
        if (!res.ok && res.error === "not_member") {
          return { kind: "ok", data: { app: a.id, updated: false, enabled_domains: [], available_domains: [], blocked: [], next_step: nextStep(status, a) } };
        }
        const blocked = [...minorBlocked, ...res.blocked.filter(b => !minorBlocked.some(m => m.domain === b.domain))];
        const enabled_domains = res.enabledDomains.filter(d => surfaceDomains.includes(d));
        const available_domains = res.availableDomains.filter(d => surfaceDomains.includes(d));
        const showWorkModes = !isMinor && (g.app === "career" || g.app === "ntwrk") && res.workModes !== undefined;
        return {
          kind: "ok",
          data: {
            app: a.id,
            updated: res.ok,
            enabled_domains,
            available_domains,
            blocked,
            ...(showWorkModes && boundedWorkModes(res.workModes) ? { work_modes: boundedWorkModes(res.workModes) } : {}),
            next_step: blocked.length && !res.ok
              ? "Requested domain changes were not allowed for this account."
              : `Updated domains for ${a.name}.`,
          },
        };
      } catch (e) {
        c.log(`[mcp] ${g.app} manage_domains failed grant=${g.id}: ${(e as Error).message}`);
        return { kind: "error", message: "Domain settings could not be updated right now." };
      }
    }
    case "list_looking_for": {
      const g = c.grant;
      if (!g || g.app !== c.host.id) return { kind: "invalid_grant" };
      const refusal = grantOwnerRefusal(await checkGrantOwner(c.hooks, g));
      if (refusal) return refusal;
      const a = c.apps[g.app];
      const hook = c.hooks.lookingFor;
      if (!hook) return { kind: "error", message: "This list is not available here." };
      const status: PublicStatus = g.personId === null ? "not_joined" : await c.hooks.status(g.personId, g.app, g.phoneKey);
      const connection = { ...connectionOf(c.host, c.surface, c.scopes), status: memberStatus[status] };
      if (g.personId === null || callLookingForTool(connection, "ListLookingForTool", true, false).lastResult === "LookingForUnavailable")
        return { kind: "ok", data: { app: a.id, looking_for: [], closed_recently: [], next_step: nextStep(status, a) } };
      let view: LookingForView | undefined;
      try {
        view = await hook(g.personId, g.app, g.phoneKey);
      } catch (e) {
        c.log(`[mcp] ${g.app} list_looking_for read failed grant=${g.id}: ${(e as Error).message}`);
        return { kind: "error", message: "The list cannot be read right now. Try again shortly." };
      }
      if (!view) {
        const current: PublicStatus = await c.hooks.status(g.personId, g.app, g.phoneKey);
        return { kind: "ok", data: { app: a.id, looking_for: [], closed_recently: [], next_step: nextStep(current, a) } };
      }
      const lc = await resolveLeakContext(c, g);
      const shown = shownLookingFor(view, lc.forbidden);
      return { kind: "ok", data: { app: a.id, looking_for: shown.looking_for, closed_recently: shown.closed_recently,
        next_step: shown.looking_for.length
          ? `Tell the person what is active. To pause one, call pause_looking_for after they ask. To close one for good, the person texts “close <ref>” to ${a.name}.`
          : `Nothing is active for the person in ${a.name}. If they want something, send it with submit_profile.` } };
    }
    case "pause_looking_for": case "resume_looking_for": {
      const g = c.grant;
      if (!g || g.app !== c.host.id) return { kind: "invalid_grant" };
      const refusal = grantOwnerRefusal(await checkGrantOwner(c.hooks, g));
      if (refusal) return refusal;
      const a = c.apps[g.app];
      const hook = c.hooks.changeLookingFor;
      if (!hook) return { kind: "error", message: "Changes are not available here." };
      const status: PublicStatus = g.personId === null ? "not_joined" : await c.hooks.status(g.personId, g.app, g.phoneKey);
      const connection = { ...connectionOf(c.host, c.surface, c.scopes), status: memberStatus[status] };
      if (g.personId === null || callLookingForTool(connection, connectorTool[name], true, false).lastResult === "LookingForUnavailable")
        return { kind: "ok", data: { app: a.id, changed: false, item: null, reason: "not_member", next_step: nextStep(status, a) } };
      const change = name === "pause_looking_for" ? "pause" : "resume";
      let result: LookingForResult;
      try {
        result = await hook(g.personId, g.app, g.phoneKey, g.id, chk.ref!, change);
      } catch (e) {
        c.log(`[mcp] ${g.app} ${name} failed grant=${g.id}: ${(e as Error).message}`);
        return { kind: "error", message: "The change is unconfirmed. Call list_looking_for to check before trying again." };
      }
      if (result.kind === "refused")
        return { kind: "ok", data: { app: a.id, changed: false, item: null, reason: result.reason, next_step: LOOKING_FOR_REFUSED[result.reason](a) } };
      const lc = await resolveLeakContext(c, g);
      const [item] = resultShowsLookingFor(c.scopes.includes("profile:read"))
        ? shownLookingFor({ entries: [result.entry], closedRecently: [], checkWithPerson: [] }, lc.forbidden).looking_for : [];
      const changed = callLookingForTool(connection, connectorTool[name], true, result.kind === "applied").lastResult === "LookingForChanged";
      return { kind: "ok", data: { app: a.id, changed, item: item ?? null, reason: null,
        next_step: result.kind === "unchanged" ? "No change: it was already in that state."
          : change === "pause" && chk.ref!.startsWith("EX-") ? `Paused. ${a.name} texted the person a confirmation. They can reply "resume ${chk.ref}" to turn it back on.`
          : change === "pause" ? `Paused. ${a.name} texted the person a confirmation. They can reply UNDO to turn it back on, or CLOSE to close it for good.`
          : `Turned back on. ${a.name} texted the person a confirmation.` } };
    }
    case "my_photos": case "photo_request": {
      const g = c.grant;
      if (!g || g.app !== c.host.id) return { kind: "invalid_grant" };
      const refusal = grantOwnerRefusal(await checkGrantOwner(c.hooks, g));
      if (refusal) return refusal;
      const a = c.apps[g.app];
      const hook = name === "my_photos" ? c.hooks.photoHoldings : c.hooks.photoRequest;
      if (!hook) return { kind: "error", message: "Photos are not available here." };
      const status: PublicStatus = g.personId === null ? "not_joined" : await c.hooks.status(g.personId, g.app, g.phoneKey);
      const adult = g.personId !== null && !await c.hooks.minorMember(g.personId, g.phoneKey);
      const { forbidden } = await resolveLeakContext(c, g);
      const called = callPhotoTool({ ...connectionOf(c.host, c.surface, c.scopes), status: memberStatus[status] }, connectorTool[name], g.personId !== null, adult);
      if (g.personId === null || called.lastResult === "PhotoToolUnavailable") {
        const unavailable = toolAllowedFor(connectorTool[name], memberStatus[status]) ? PHOTO_UNAVAILABLE_TEXT : nextStep(status, a);
        return { kind: "ok", data: name === "my_photos" ? { app: a.id, text: unavailable, photos: [] } : { app: a.id, status: "unavailable", text: unavailable } };
      }
      if (name === "my_photos") {
        let view: PhotoHoldingsView | undefined;
        try {
          view = await c.hooks.photoHoldings!(g.personId, g.app, g.phoneKey);
        } catch (e) {
          c.log(`[mcp] ${g.app} my_photos read failed grant=${g.id}: ${(e as Error).message}`);
          return { kind: "error", message: "The photo list cannot be read right now. Try again shortly." };
        }
        if (!view) return { kind: "ok", data: { app: a.id, text: PHOTO_UNAVAILABLE_TEXT, photos: [] } };
        return { kind: "ok", data: { app: a.id, ...shownPhotos(view, forbidden) } };
      }
      try {
        const answer = await c.hooks.photoRequest!(g.personId, g.app, g.phoneKey, chk.words!);
        const text = answer.text && photoTextClean(answer.text, forbidden) ? answer.text : PHOTO_REQUEST_TEXT[answer.status];
        return { kind: "ok", data: { app: a.id, status: answer.status, text } };
      } catch (e) {
        c.log(`[mcp] ${g.app} photo_request failed grant=${g.id}: ${(e as Error).message}`);
        return { kind: "error", message: "The photo request is unconfirmed. The person can text MY PHOTOS to check before trying again." };
      }
    }
    case "get_updates": {
      const g = c.grant;
      if (!g) return { kind: "invalid_grant" };
      const refusal = grantOwnerRefusal(await checkGrantOwner(c.hooks, g));
      if (refusal) return refusal;
      const a = c.apps[g.app];
      if (!c.hooks.updates) return { kind: "error", message: "Updates are not available here yet." };
      const lc = await resolveLeakContext(c, g);
      const gate = (summary: string, allow?: readonly string[]) => passesOutputGate(summary, {
        forbidden: lc.forbidden, facts: lc.facts,
        allow: allow?.length ? [...lc.allow, ...allow] : lc.allow,
        contacts: true, canaryShapes: true,
      });
      // Someone else's reference, an unknown one or an expired one reads as "nothing new", like an empty inbox.
      const rawUpdates = g.personId === null
        ? []
        : chk.feedback
          ? await c.hooks.updates(g.personId, g.app, c.assistant ?? "web", chk.token, gate, chk.feedback)
          : await c.hooks.updates(g.personId, g.app, c.assistant ?? "web", chk.token, gate);
      const updates = rawUpdates
        .filter(u => {
          const url = safeExternalUrl(u.externalUrl);
          return gate(u.summary, url ? [url] : undefined);
        })
        .map(u => formatPublicUpdate(u, gate));
      return { kind: "ok", data: { app: a.id, updates, next_step: updates.length ? "Tell the person briefly. They answer by replying to the text." : `Nothing new from ${a.name}.` } };
    }
  }
}
