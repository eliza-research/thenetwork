import { publicAppId } from "../../core/src/types.ts";
import { setTimeout as waitForMs } from "node:timers/promises";
import { createHmac } from "node:crypto";
import {
  ATTRIBUTION_COOKIE_NAME,
  devShortcutsAllowed,
  INVALID_BIRTHDATE_MESSAGE,
  ipBucket,
  parseAttribution,
  parseAttributionCookieHeader,
  parseJoin,
  type Env,
  type SignupAttribution,
} from "@thenetwork/platform";
import { verifyProxyHeaders } from "@thenetwork/platform/src/proxy.ts";
import { readCappedText } from "@thenetwork/core/body";
import {
  browserEntryMayResume, browserFormOf, browserSignupAppAllowed, browserSignupConsentAllowed,
  browserSignupJoinAllowed, browserSignupMemberAllowed, browserSignupOpenAllowed, browserSignupOwnerBindingAllowed,
  initial as browserInitial, mayCompareBrowserDigest, sessionMatchesConsent, step as stepBrowser, storedPageOf,
} from "@thenetwork/core/rules/oauthBrowserAuthorization";
import { requestIsLive } from "@thenetwork/core/rules/oauthGrantIssuance";
import {
  type AuthPage, type AuthView, type CalendarDate, type Reply as PageReply, canApprove, canCancelRequest, canChangePhone, canLeaveSignup, canOpenPage, canOpenSignup, canResendCode, canRetryConnection, canReturnFromCloud,
  ageOnDate, birthdateAccepted, calendarDateOfDay, canSolveCheck, canSubmitCode, canSubmitPhone, canSubmitSignup, checkFor, codeSendFailureReply, initial as pageInitial,
  openSignup, signupAdultDate, signupClockDay, solveCheck, storedStepView,
} from "@thenetwork/core/rules/authorizationPages";
import { issueConnectorGrant } from "../../core/src/vibe/oauthGrantIssuanceShell.js";
import {
  type TokenAuthority, type TokenFlow, type TokenReason, accessTokenAuthority, canReadAuthority, canReadCodeBinding, canReadRefreshBinding,
  canRecordRotation, codeCanBeConsumed, initial as tokenInitial, step as stepToken, tokenRevocation,
} from "@thenetwork/core/rules/oauthTokenLifecycle";
import {
  browserGrantVisibility, browserOwnsLiveGrant, browserRemovalProofMatches, consentsPageReadsSession, grantCardNamesItsApp, removalConfirmationEndsAt,
  removalFormMayRevoke, removalListRetry, type RemoveReply,
} from "@thenetwork/core/rules/connectedAssistants";
import {
  configuredHostServes, connectorAddressCeilingMinute, connectorAnonymousPerAddressMinute, connectorLimitKey, connectorRegisterBucket,
  connectorRegisterLimit, connectorRequestsPerGrantMinute, connectorTokenAddressCeilingMinute,
  connectorTokenPerGrantMinute, grantServesApp, hostBindsApp, profileDailyCap, profileLimitReached, type RegisterBucket, siteOffersOpenAi,
} from "@thenetwork/core/rules/connectorTools";
import { assistantGrantCounts, projectAssistantActivity } from "@thenetwork/core/rules/notificationDelivery";
import { signupDraftAfterAgeRecorded, signupDraftAfterSignup, signupDraftAppEnabled, signupDraftClaimRoute, signupDraftRefusedRoute } from "@thenetwork/core/rules/mcpSignupDraft";
import { confirmHandoff, grantHandoff, offerHandoff } from "./signup-handoff.ts";
import { toAppId } from "../../core/src/types.ts";
import { appAtPath, connectorApp, connectorSurface, defaultApps, defaultHostMap, domainsOn, isDomainId, mcpPath, type DomainId, type McpApp, type McpAppId, type Surface } from "./apps.ts";
import type { AssistantKind, BrowserSignup, PlatformHooks, SignedIn } from "./hooks.ts";
import { codePage, consentPage, consentsPage, messagePage, phonePage, phoneSendError, signupCompletePage, signupPage, type SignupPrefill } from "./pages.ts";
import { UNNAMED_HUB_APP_PREFIX } from "@thenetwork/ui/auth";
import { DEFAULT_SCOPES, FINISH_SIGNUP_REDIRECT_URI, MemoryOAuthStore, samePendingAuthPage, type AssistantGrantCandidate, type AuthCode, type AuthRequest, type ClientAuthMethod, type Grant, type BrowserGrantRemoval, type OAuthClient, type OAuthStore, type Scope, SCOPES, scopesOn, type Token } from "./store.ts";
import { callTool, canCallTool, checkArgs, checkGrantOwner, connectionOf, TOOL_NAMES, TOOL_SCOPE, tokenCovers, type ToolName, type ToolOutcome, toolDefs, toolInstructions } from "./tools.ts";
import { cookieValue, isLoopbackHost, json, pkceS256, randomId, randomToken, readForm, readJson, safeEqual, sha256hex, validChallenge, validVerifier } from "./util.ts";
import { isDevLoopbackUrl } from "../../core/src/dev-loopback.ts";
import { isCity } from "../../core/src/types.ts";

export const LATEST_PROTOCOL = "2026-07-28";
export const MODERN_PROTOCOLS = ["2026-07-28"] as const;
export const LEGACY_PROTOCOLS = ["2025-11-25", "2025-06-18", "2025-03-26"] as const;
const META_VERSION = "io.modelcontextprotocol/protocolVersion";
const META_CAPS = "io.modelcontextprotocol/clientCapabilities";
const SERVER_INFO = { name: "the-network", title: "The Network", version: "1.0.0" };
const readSignupForm = (req: Request) => readForm(req, { repeatableField: "domains" });


/** Redirect hosts of OpenAI clients (ChatGPT, Codex). A client that returns there is on the OpenAI surface. */
export const OPENAI_REDIRECT_HOSTS = ["chatgpt.com", "chat.openai.com", "platform.openai.com", "openai.com"];

export interface McpHandlerOptions {
  platform: PlatformHooks;
  apps?: Record<McpAppId, McpApp>;
  store?: OAuthStore;
  /** The issuer (and site origin) of an app. Default https://<domain>. http is allowed for loopback hosts only. */
  issuer?: string | ((app: McpApp) => string);
  hostMap?: Record<string, McpAppId>;
  /** The surface of /mcp (default "full"). /mcp/openai is always the OpenAI surface. */
  surface?: Surface;
  /** Owned dev-only DCR OpenAI connections on /mcp. Default off. Turning off suspends access, not grants; explicit revocation still works. Public /mcp/openai stays filtered. */
  privateOpenAiApps?: readonly McpAppId[];
  now?: () => number;
  env?: Env;
  /**
   * PLATFORM_PROXY_SECRET: the site Workers sign the visitor IP and the site host with it
   * (packages/platform/src/proxy.ts). Only a valid signature makes the backend trust them.
   */
  proxySecret?: string;
  /** Dev site proxy only (PLATFORM_ENV=dev): trust X-Forwarded-Host without a secret. */
  trustForwardedHost?: boolean;
  /** The one header that holds the client IP when no proxy secret is used (for example cf-connecting-ip). */
  trustedIpHeader?: string;
  /** More browser origins that may call /mcp (the app's own site origin is always allowed). */
  allowedOrigins?: string[];
  /** Turnstile on the code page. `app` lets the verifier check the token's hostname against that site's hosts. */
  turnstile?: { siteKey: string; verify(token: string | undefined, ip: string, app?: McpAppId): Promise<boolean> };
  /** OAuth Client ID Metadata Documents: the fetch used to read a client's https client_id. Without it, CIMD is off. */
  cimdFetch?: typeof fetch;
  ttl?: Partial<typeof TTL>;
  limits?: Partial<typeof LIMITS & { registerPerIpHour: number; registerAssistantPerIpHour: number }>;
  /** The minimum time of the "text me a code" answer, so a known and an unknown number look the same (default 700 ms). */
  minOtpStartMs?: number;
  log?: (s: string) => void;
}

export const TTL = {
  accessMs: 15 * 60_000,
  refreshMs: 30 * 24 * 3_600_000,
  /** A consent lasts at most this long; then the person signs in again. */
  grantMs: 90 * 24 * 3_600_000,
  codeMs: 5 * 60_000,
  /** A sign-in request (it holds the number once the person types it) lasts at most this long; then it is swept. */
  requestMs: 10 * 60_000,
};
export const LIMITS = {
  authorizePerIpHour: 60,
  tokenPerGrantMinute: connectorTokenPerGrantMinute,
  tokenPerIpMinute: connectorTokenAddressCeilingMinute,
  mcpPerIpMinute: connectorAnonymousPerAddressMinute,
  mcpPerGrantMinute: connectorRequestsPerGrantMinute,
  mcpIpCeilingMinute: connectorAddressCeilingMinute,
  statusPerGrantMinute: 30,
};

export interface McpHandler {
  /** The answer for an MCP or OAuth path, or undefined for any other path. Pass the HTTP server for the socket address. */
  fetch(req: Request, server?: { requestIP(req: Request): { address: string } | null }): Promise<Response | undefined>;
  store: OAuthStore;
  /**
   * Revoke a phone's grants in one app or every app. With `forget`, the matching grants and sign-in
   * requests are deleted. A verified account erasure uses `forgetPerson` instead.
   */
  revokeAllFor(e164: string, app?: McpAppId, o?: { forget?: boolean }): Promise<number>;
  /** Erase the verified person's grants and approvals across phone bindings, in one app or every app. */
  forgetPerson(personId: string, app?: McpAppId): Promise<number>;
  discardSignupDrafts(phoneKeys: readonly string[]): Promise<void>;
  discardAgeRefusedSignupDrafts(phoneKey: string): Promise<void>;
  /** Current local connector authority for opening inbox items from one app in a hosted assistant. */
  assistantUpdateSurfaces(personId: string, app: McpAppId): Promise<AssistantKind[]>;
  /** Map grants under the provider claim lock for the already verified current owner. */
  assistantUpdateSurfacesForClaim(candidates: readonly AssistantGrantCandidate[]): AssistantKind[];
  /** Delete what expired (store.sweep), at most once a minute. Every OAuth request calls it; call it on a timer too, so nothing waits for traffic. */
  sweep(): Promise<void>;
}

interface Ctx { app: McpApp; host: McpApp; issuer: string; ip: string; req: Request; url: URL }
interface Authed { token: Token; grant: Grant; client: OAuthClient }

type PageForm = "phone" | "code" | "resend" | "change_phone" | "consent" | "cancel";

const isFinishSignupRequest = (r: Pick<AuthRequest, "redirectUri">) => r.redirectUri === FINISH_SIGNUP_REDIRECT_URI;
const redirectOriginOf = (r: Pick<AuthRequest, "redirectUri">) => (isFinishSignupRequest(r) ? undefined : new URL(r.redirectUri).origin);

/**
 * The page that sent a form (spec/authorizationPages.md), from the route and the stored request. The phone, code and
 * consent forms are only on their own pages; Cancel is on the page of the stored step. A code was sent when the request
 * holds a number. A posted phone form carries the person's answer to the security check, so the check is solved here
 * and the server verifies the answer next (a failed answer is the reply ReplyCheckFailed).
 */
function sentFrom(r: AuthRequest, form: PageForm, turnstileOn: boolean): AuthPage {
  const stepWord = form === "cancel" ? r.step : form === "resend" || form === "change_phone" ? "code" : form;
  const view = storedStepView(stepWord);
  const page: AuthPage = {
    ...pageInitial, view, turnstileOn, securityCheck: checkFor(view, turnstileOn),
    codeSent: r.e164 !== null, consentSeen: r.step === "consent" || r.step === "enrolled",
  };
  return canSolveCheck(page) ? solveCheck(page) : page;
}

/** The generated guard of a form for one reply (spec/authorizationPages.md). Don't allow on a consent page cancels. */
function formAllows(page: AuthPage, form: PageForm, approving: boolean, reply: PageReply): boolean {
  if (form === "phone") return canSubmitPhone(page, reply);
  if (form === "code") return canSubmitCode(page, reply);
  if (form === "resend") return canResendCode(page, reply);
  if (form === "change_phone") return canChangePhone(page, reply);
  if (form === "consent" && approving) return canApprove(page, reply);
  return canCancelRequest(page, reply);
}

/** The reply that each form asks for: the guard of the form with this reply is the gate in front of its route. */
const askedReply = (form: PageForm, approving: boolean): PageReply =>
  form === "phone" ? "ReplyCode"
  : form === "code" ? "ReplyConsent"
  : form === "resend" ? "ReplyCodeResent"
  : form === "change_phone" ? "ReplyPhone"
  : form === "consent" && approving ? "ReplyApproved"
  : "ReplyDeclined";

const cloudReturnAllows = (reply: PageReply, turnstileOn: boolean): boolean =>
  canReturnFromCloud({ ...pageInitial, view: "CloudView", turnstileOn }, reply);

/** Bind the displayed form to this request, browser, owner and action without exposing their identity. */
const signupFormProof = (r: AuthRequest, action: "signup" | "approval") =>
  createHmac("sha256", r.browserHash).update(JSON.stringify(["oauth-browser-signup/v1", r.id, publicAppId(r.app), r.personId, action])).digest("hex");

function signupInvitation(app: McpApp, value: string | null): string | undefined {
  const typed = value?.trim() ?? "";
  if (!typed) return;
  const prefix = `https://${app.domain}/SKILL.md#invite=`;
  const token = typed.startsWith(prefix) ? typed.slice(prefix.length) : typed;
  return /^[A-Za-z0-9_-]{43}$/.test(token) && Buffer.from(token, "base64url").toString("base64url") === token ? token : undefined;
}

const tokenErrors: Record<TokenReason, [error: string, description?: string]> = {
  NoReason: ["invalid_grant"],
  InvalidGrant: ["invalid_grant"],
  CodeExpired: ["invalid_grant", "The code expired."],
  RedirectMismatch: ["invalid_grant", "redirect_uri does not match."],
  VerifierMismatch: ["invalid_grant", "code_verifier does not match."],
  InvalidScope: ["invalid_scope"],
  InvalidTarget: ["invalid_target"],
};
const tokenAuthority: Record<"valid" | "invalid" | "unavailable", TokenAuthority> = {
  valid: "Current", invalid: "Invalid", unavailable: "Unavailable",
};

/** The day of the profile limit: the store's fixed window (spec/connectorTools.md, "what the shell owns"). */
const PROFILE_DAY_MS = 86_400_000;

const OWNED = (p: string) =>
  p === "/mcp" || p.startsWith("/mcp/") || p.startsWith("/oauth/") ||
  p.startsWith("/.well-known/oauth-authorization-server") || p.startsWith("/.well-known/oauth-protected-resource");

const rpcError = (id: unknown, code: number, message: string, data?: unknown) =>
  ({ jsonrpc: "2.0", id: id ?? null, error: { code, message, ...(data !== undefined ? { data } : {}) } });

/** Mcp-Name may carry =?base64?...?= (2026-07-28 Value Encoding). */
function decodeHeaderValue(v: string | null): string | null {
  if (v === null) return null;
  const m = /^=\?base64\?([A-Za-z0-9+/=]*)\?=$/.exec(v);
  if (!m) return v;
  try { return Buffer.from(m[1]!, "base64").toString("utf8"); } catch { return null; }
}

function parseScopes(s: string | null | undefined, offered: readonly Scope[]): Scope[] | undefined {
  if (s === null || s === undefined || s.trim() === "") return DEFAULT_SCOPES.filter(p => offered.includes(p));
  const parts = [...new Set(s.trim().split(/\s+/))];
  if (!parts.every(p => (SCOPES as readonly string[]).includes(p))) return undefined;
  const granted = (parts as Scope[]).filter(p => offered.includes(p));
  return granted.length ? granted : undefined;
}

/** RFC 7591 redirect URI rules: absolute, no fragment, no userinfo, https; http only for a loopback host. */
export function redirectUriAllowed(raw: unknown): raw is string {
  if (typeof raw !== "string" || raw.length > 512 || raw.includes("*")) return false;
  let u: URL;
  try { u = new URL(raw); } catch { return false; }
  if (u.hash || raw.includes("#") || u.username || u.password) return false;
  if (u.protocol === "https:") return !!u.hostname;
  return u.protocol === "http:" && isLoopbackHost(u.hostname);
}

const isOpenAiHost = (host: string) => OPENAI_REDIRECT_HOSTS.some(h => host === h || host.endsWith(`.${h}`));

/** Redirect hosts per hosted assistant, for the inbox's surface signals (packages/notify). Loopback clients are "local_agent"; unknown clients are "web". */
export const ASSISTANT_REDIRECT_HOSTS: Record<Exclude<AssistantKind, "web" | "local_agent">, string[]> = {
  chatgpt: OPENAI_REDIRECT_HOSTS,
  claude: ["claude.ai", "claude.com", "anthropic.com"],
  grok: ["grok.com", "x.ai"],
};

/** Which assistant surface an OAuth client represents, from its redirect URIs (loopback CLI/IDE clients map to "local_agent"). */
export function assistantOf(client: Pick<OAuthClient, "redirectUris" | "surface"> & { name?: string | null }): AssistantKind {
  if (client.surface === "openai") return "chatgpt";
  const parsed = client.redirectUris.flatMap(u => { try { return [new URL(u)]; } catch { return []; } });
  const hosts = parsed.map(u => u.hostname);
  for (const [kind, list] of Object.entries(ASSISTANT_REDIRECT_HOSTS) as [Exclude<AssistantKind, "web" | "local_agent">, string[]][])
    if (hosts.some(h => list.some(d => h === d || h.endsWith(`.${d}`)))) return kind;
  if (parsed.length > 0 && parsed.length === client.redirectUris.length && parsed.every(u => isLoopbackHost(u.hostname))) {
    return "local_agent";
  }
  return "web";
}

export function createMcpHandler(o: McpHandlerOptions): McpHandler {
  const env = o.env ?? process.env;
  const apps = o.apps ?? defaultApps();
  if (o.privateOpenAiApps?.length && !devShortcutsAllowed(env)) throw new Error("privateOpenAiApps is for an owned dev runtime only");
  const privateOpenAiApps = new Set(o.privateOpenAiApps ?? []);
  const store = o.store ?? new MemoryOAuthStore();
  const now = o.now ?? Date.now;
  const ttl = { ...TTL, ...o.ttl };
  const lim = { ...LIMITS, ...o.limits };
  const registerOverride: Record<RegisterBucket, number | undefined> = { AssistantRegisterBucket: o.limits?.registerAssistantPerIpHour, AddressRegisterBucket: o.limits?.registerPerIpHour };
  const log = o.log ?? (s => console.log(s));
  /** Recompute the affected assistant from all of the person's grants after an OAuth change. */
  async function reconcileAssistantSignal(grant: Grant | undefined) {
    const personId = grant?.personId;
    const publish = o.platform.assistantLinked?.bind(o.platform);
    if (!grant || !personId || !publish) return;
    try {
      const client = await store.getClient(grant.clientId);
      if (!client) return;
      const assistant = assistantOf(client);
      // spec/notificationDelivery.md, "One app's removal keeps an assistant active while another grant remains"
      await store.projectAssistantGrants(personId, now, async candidates => {
        let hasEligibleGrant = false;
        let checksComplete = true;
        const owners = new Map<string, boolean | undefined>();
        for (const { grant: candidate, client: caller } of candidates) {
          if (!assistantGrantCounts(candidate.personId === personId, assistantOf(caller) === assistant,
            grantAllowsUpdates(candidate, caller), candidate.revokedAt === null && candidate.expiresAt > now())) continue;
          if (!owners.has(candidate.phoneKey)) owners.set(candidate.phoneKey, await assistantGrantOwnerCurrent(candidate));
          const owner = owners.get(candidate.phoneKey);
          if (owner === undefined) checksComplete = false;
          if (owner && candidate.expiresAt > now()) { hasEligibleGrant = true; break; }
        }
        const activity = projectAssistantActivity(hasEligibleGrant, checksComplete);
        if (activity !== "AssistantUnchanged") await publish(personId, assistant, activity === "AssistantActive");
      });
    } catch (error) {
      log(`[mcp] assistant signal could not be reconciled: ${(error as Error).message}`);
    }
  }
  async function assistantGrantOwnerCurrent(grant: Grant): Promise<boolean | undefined> {
    const owner = await checkGrantOwner(o.platform, grant);
    if (owner === "GrantOwnerUnavailable") return;
    if (owner !== "GrantOwnerMatches") return false;
    try { return !await o.platform.grantIsBanned(grant.phoneKey, grant.personId); } catch { return; }
  }
  /** Every revocation goes through here, so the inbox always hears about it. */
  async function revokeGrant(id: string, at: number, owner?: BrowserGrantRemoval) {
    const ok = await store.revokeGrant(id, at, owner);
    if (ok) await reconcileAssistantSignal(await store.getGrant(id));
    return ok;
  }
  async function revokeGrantWithAudit(grant: Grant, at: number, detail: string) {
    if (await revokeGrant(grant.id, at)) {
      await store.audit({ at, kind: "consent_revoked", clientId: grant.clientId, grantId: grant.id, app: grant.app, detail });
    }
  }
  const hostMap = o.hostMap ?? defaultHostMap(apps);
  const dev = devShortcutsAllowed(env);
  if (o.trustForwardedHost && !dev) throw new Error("trustForwardedHost is for the dev site proxy only (PLATFORM_ENV=dev)");
  const issuers = new Map(Object.values(apps).map(a => {
    const u = new URL(typeof o.issuer === "function" ? o.issuer(a) : o.issuer ?? `https://${a.domain}`);
    if (u.protocol !== "https:" && !(u.protocol === "http:" && isLoopbackHost(u.hostname))) throw new Error(`the issuer for ${a.id} must be https (http only on a loopback host)`);
    if (u.pathname.replace(/\/+$/, "") || u.search || u.hash || u.username || u.password) throw new Error(`the issuer for ${a.id} must be an origin with no path`);
    return [a.id, u] as const;
  }));
  const issuerOf = (a: McpApp) => issuers.get(a.id)!.origin;
  const secureCookies = (a: McpApp) => issuers.get(a.id)!.protocol === "https:";
  const browserCookie = (host: McpApp, app: McpAppId) => {
    if (!secureCookies(host)) return `mcp_auth_${app}`;
    return host.id === app ? "__Host-mcp_auth" : `__Host-mcp_auth_${app}`;
  };
  let lastSweep: number | undefined;
  async function sweep() {
    const at = now();
    if (lastSweep !== undefined && at - lastSweep < 60_000) return;
    lastSweep = at;
    await store.sweep(at);
  }

  function resourceOf(issuer: string, host: McpAppId, app: McpAppId, surface: Surface): string {
    const path = mcpPath(host, app, surface);
    if (path === undefined) throw new Error(`${host} does not serve ${app}`);
    return `${issuer}${path}`;
  }
  const resourceFor = (c: Pick<Ctx, "issuer" | "host" | "app">, surface: Surface) => resourceOf(c.issuer, c.host.id, c.app.id, surface);
  const prmUrl = (resource: string) => { const u = new URL(resource); return `${u.origin}/.well-known/oauth-protected-resource${u.pathname}`; };
  function servedResource(raw: string, c: Pick<Ctx, "issuer" | "host">): { app: McpAppId; surface: Surface; resource: string } | undefined {
    let u: URL;
    try { u = new URL(raw); } catch { return undefined; }
    if (u.hash || u.search || `${u.protocol.toLowerCase()}//${u.host.toLowerCase()}` !== c.issuer) return undefined;
    const path = u.pathname.replace(/\/+$/, "");
    const at = appAtPath(c.host.id, path);
    return at && apps[at.app] ? { ...at, resource: `${c.issuer}${path}` } : undefined;
  }
  function canonicalResource(raw: string, c: Pick<Ctx, "issuer" | "host" | "app">): string | undefined {
    const served = servedResource(raw, c);
    return served && served.app === c.app.id && (served.surface !== "openai" || openAiOn(c)) ? served.resource : undefined;
  }
  const challenge = (resource: string, extra: Record<string, string> = {}) =>
    "Bearer " + Object.entries({ resource_metadata: prmUrl(resource), scope: "membership:read", ...extra }).map(([k, v]) => `${k}="${v.replace(/"/g, "'")}"`).join(", ");

  async function limited(bucket: string, max: number, windowMs: number): Promise<boolean> {
    return (await store.hit(bucket, windowMs, now())) > max;
  }
  const tooMany = (retry: number) => json(429, { error: "rate_limited" }, { "retry-after": String(retry) });

  async function resolve(req: Request, peer?: string): Promise<{ app: McpApp; ip: string } | undefined> {
    const signed = await verifyProxyHeaders(req, o.proxySecret, Math.floor(now() / 1000));
    const fwd = signed?.host ?? (o.trustForwardedHost ? req.headers.get("x-forwarded-host") : null);
    const host = (fwd ?? req.headers.get("host") ?? new URL(req.url).host).trim().toLowerCase().replace(/\.$/, "");
    const id = hostMap[host];
    if (!id || !apps[id]) return undefined;
    const ip = (signed?.ip ?? (o.trustedIpHeader ? req.headers.get(o.trustedIpHeader)?.split(",")[0] : undefined))?.trim() || peer || "unknown";
    return { app: apps[id], ip };
  }

  /** A browser Origin, when present, must be the site itself (or a configured origin). */
  function originOk(c: Ctx, extra: string[] = []): boolean {
    const origin = c.req.headers.get("origin");
    if (!origin) return true;
    if (origin === c.issuer || extra.includes(origin)) return true;
    // The site's own hosts (its www name and its Pages name) are this site too.
    try { const h = new URL(origin).host; if (origin.startsWith("https://") && hostMap[h] === c.host.id) return true; } catch { /* not a URL */ }
    // The pages send Referrer-Policy: no-referrer, so a browser's own form POST carries "Origin: null".
    // Sec-Fetch-Site is set by the browser only (a page cannot forge it): same-origin is this site.
    return origin === "null" && c.req.headers.get("sec-fetch-site") === "same-origin";
  }

  // ---------------------------------------------------------------- clients
  // Private pilot is DCR-only. Re-check persisted clients on every auth/write path so an
  // operator disabling the opt-in suspends access without deleting consent or blocking revoke.
  function openAiOn(c: Pick<Ctx, "app" | "host">): boolean {
    return c.app.openai && siteOffersOpenAi(connectorApp[c.host.id], connectorApp[c.app.id]);
  }

  function openAiUnavailable(c: Pick<Ctx, "app" | "host">, client: OAuthClient): boolean {
    const openAi = assistantOf(client) === "chatgpt" || (client.kind === "cimd" && isOpenAiHost(new URL(client.id).hostname));
    return openAi && !openAiOn(c) && !loveChatGptClient(c, client) && (client.kind !== "dcr" || !privateOpenAiApps.has(c.app.id));
  }

  function chatGptRedirects(uris: readonly string[]): boolean {
    return uris.length > 0 && uris.every(uri => {
      const u = new URL(uri);
      return u.protocol === "https:" && !u.username && !u.password && ["chatgpt.com", "chat.openai.com"].includes(u.host);
    });
  }

  function loveChatGptClient(c: Pick<Ctx, "app">, client: OAuthClient): boolean {
    return c.app.id === "love" && client.app === "love" && client.kind === "dcr" && chatGptRedirects(client.redirectUris);
  }

  function grantAllowsUpdates(grant: Grant, client: OAuthClient): boolean {
    const app = apps[grant.app], host = apps[client.app];
    if (!app || !host || !hostBindsApp(connectorApp[host.id], connectorApp[app.id]) || !tokenCovers("get_updates", grant.scopes)) return false;
    const pathSurface = grant.resource.endsWith("/openai") ? "openai" : o.surface ?? "full";
    if (grant.resource !== resourceOf(issuerOf(host), host.id, app.id, pathSurface)) return false;
    const surface = pathSurface === "openai" || client.surface === "openai" ? "openai" : "full";
    return configuredHostServes(connectorSurface[surface], connectorApp[app.id], openAiOn({ app, host }))
      && !openAiUnavailable({ app, host }, client);
  }

  function localUpdateSurface(grant: Grant, client: OAuthClient, at: number): AssistantKind | undefined {
    if (grant.revokedAt !== null || grant.expiresAt <= at || !grantAllowsUpdates(grant, client)) return;
    const authority = grant.cloudAuthority;
    if (grant.id.startsWith("grant_cloud_") || authority) {
      if (!authority || toAppId(authority.app) !== grant.app || authority.resource !== grant.resource || authority.phoneKey !== grant.phoneKey
        || grant.expiresAt > authority.expiresAt || authority.expiresAt <= at) return;
    }
    const assistant = assistantOf(client);
    return assistant === "web" ? undefined : assistant;
  }


  async function getClient(id: string, c: Ctx): Promise<OAuthClient | undefined> {
    if (id.length > 512) return undefined;
    const known = await store.getClient(id);
    if (known && (known.kind === "dcr" || now() - known.createdAt < 24 * 3_600_000)) return known;
    const allowLoopbackCimd = dev && env.PLATFORM_ENV === "dev" && isDevLoopbackUrl(id, env);
    if (!o.cimdFetch || (!id.startsWith("https://") && !allowLoopbackCimd)) return known;
    return cimdClient(id, c);
  }

  async function cimdClient(id: string, c: Ctx): Promise<OAuthClient | undefined> {
    let u: URL;
    try { u = new URL(id); } catch { return undefined; }
    const allowLoopbackCimd = dev && env.PLATFORM_ENV === "dev" && isDevLoopbackUrl(id, env);
    if (allowLoopbackCimd) {
      if ((u.protocol !== "http:" && u.protocol !== "https:") || u.pathname === "/" || u.hash || u.username || u.password) return undefined;
    } else if (u.protocol !== "https:" || u.pathname === "/" || u.hash || u.username || u.password || /^[\d.]+$|^\[/.test(u.hostname) || isLoopbackHost(u.hostname)) {
      return undefined;
    }
    let doc: Record<string, unknown> | undefined;
    try {
      const res = await o.cimdFetch!(id, { redirect: "error", headers: { accept: "application/json" }, signal: AbortSignal.timeout(5_000) });
      const text = res.ok ? await readCappedText(res, 5_120) : "";
      if (text && text !== "too_large") doc = JSON.parse(text);
    } catch { return undefined; }
    if (!doc || doc.client_id !== id) return undefined;
    const uris = Array.isArray(doc.redirect_uris) ? doc.redirect_uris : [];
    const method = doc.token_endpoint_auth_method ?? "none";
    if (!uris.length || uris.length > 10 || !uris.every(redirectUriAllowed) || method !== "none") return undefined;
    const surface: Surface = uris.some(r => isOpenAiHost(new URL(r).hostname)) || isOpenAiHost(u.hostname) ? "openai" : "full";
    if (surface === "openai" && !openAiOn(c)) return undefined;
    const client: OAuthClient = {
      id, secretHash: null, name: typeof doc.client_name === "string" ? doc.client_name.replace(/[\u0000-\u001f]/g, "").slice(0, 100) || u.hostname : u.hostname,
      redirectUris: uris, authMethod: "none", app: c.host.id, surface, kind: "cimd", createdAt: now(),
    };
    await store.putClient(client);
    return client;
  }

  async function register(c: Ctx): Promise<Response> {
    if (c.req.method !== "POST") return json(405, { error: "method_not_allowed" }, { allow: "POST" });
    const b = await readJson(c.req);
    const uris = b?.redirect_uris;
    const listed = Array.isArray(uris) && uris.length >= 1 && uris.length <= 5;
    const allowed = listed && uris.every(redirectUriAllowed);
    const isHostedAssistantUri = (uri: string) => {
      const kind = assistantOf({ redirectUris: [uri], surface: "full" });
      return kind !== "web" && kind !== "local_agent";
    };
    const bucket = connectorRegisterBucket(allowed && (uris as string[]).every(isHostedAssistantUri));
    if (await limited(`reg:${bucket}:${sha256hex(ipBucket(c.ip))}`, registerOverride[bucket] ?? connectorRegisterLimit(bucket), 3_600_000)) return tooMany(3600);
    const bad = (d: string, error = "invalid_client_metadata") => json(400, { error, error_description: d });
    if (!b) return bad("The body must be a JSON object.");
    if (!listed) return bad("redirect_uris must list 1 to 5 URIs.", "invalid_redirect_uri");
    if (!allowed) return bad("Each redirect URI must be https (http only for localhost), with no fragment and no wildcard.", "invalid_redirect_uri");
    const method = (b.token_endpoint_auth_method ?? "client_secret_basic") as ClientAuthMethod;
    if (!["none", "client_secret_basic", "client_secret_post"].includes(method)) return bad("token_endpoint_auth_method must be none, client_secret_basic or client_secret_post.");
    const grants = (b.grant_types ?? ["authorization_code", "refresh_token"]) as unknown[];
    if (!Array.isArray(grants) || !grants.every(g => g === "authorization_code" || g === "refresh_token")) return bad("grant_types may be authorization_code and refresh_token only.");
    const responses = (b.response_types ?? ["code"]) as unknown[];
    if (!Array.isArray(responses) || !responses.every(r => r === "code")) return bad("response_types may be code only.");
    if (b.scope !== undefined && (typeof b.scope !== "string" || !parseScopes(b.scope, scopesOn(c.app.id)))) return bad(`Supported scopes: ${scopesOn(c.app.id).join(", ")}.`);
    const rawName = typeof b.client_name === "string" ? b.client_name.replace(/[\u0000-\u001f]/g, "").slice(0, 100) : null;
    const name = rawName && rawName.trim() ? rawName : null;
    const loveChatGpt = c.app.id === "love" && c.host.id === "love" && chatGptRedirects(uris as string[]);
    const surface: Surface = !loveChatGpt && !privateOpenAiApps.has(c.app.id) && (uris as string[]).some(r => isOpenAiHost(new URL(r).hostname)) ? "openai" : "full";
    if (surface === "openai" && !openAiOn(c)) return bad("This app is not available for this client.");
    const secret = method === "none" ? null : randomToken("ntws_");
    const client: OAuthClient = { id: `mcp_${randomId()}`, secretHash: secret ? sha256hex(secret) : null, name, redirectUris: uris as string[], authMethod: method, app: c.host.id, surface, kind: "dcr", createdAt: now() };
    await store.putClient(client);
    await store.audit({ at: now(), kind: "client_registered", clientId: client.id, grantId: null, app: c.app.id, detail: `${method} ${surface}` });
    return json(201, {
      client_id: client.id, ...(secret ? { client_secret: secret, client_secret_expires_at: 0 } : {}),
      client_id_issued_at: Math.floor(client.createdAt / 1000), client_name: name ?? undefined, redirect_uris: client.redirectUris,
      token_endpoint_auth_method: method, grant_types: grants, response_types: ["code"], scope: (parseScopes(b.scope as string | undefined, scopesOn(c.app.id)) ?? DEFAULT_SCOPES).join(" "),
    });
  }

  /** Client authentication at the token and revocation endpoints. */
  async function authClient(c: Ctx, form: URLSearchParams): Promise<OAuthClient | Response> {
    const fail = () => json(401, { error: "invalid_client" }, { "www-authenticate": 'Basic realm="oauth"' });
    let id = form.get("client_id"), secret = form.get("client_secret"), basic = false;
    const auth = c.req.headers.get("authorization");
    const basicMatch = auth ? /^Basic +(.*)$/i.exec(auth) : null;
    if (basicMatch) {
      let dec = "";
      try { dec = Buffer.from(basicMatch[1]!, "base64").toString("utf8"); } catch { return fail(); }
      const i = dec.indexOf(":");
      if (i < 0) return fail();
      let bid: string, bsec: string;
      try { [bid, bsec] = [decodeURIComponent(dec.slice(0, i)), decodeURIComponent(dec.slice(i + 1))]; } catch { return fail(); }
      if (id && id !== bid) return fail();
      if (secret) return fail(); // one method per request
      id = bid; secret = bsec; basic = true;
    }
    if (!id) return fail();
    const client = await getClient(id, c);
    if (!client || client.app !== c.host.id) return fail();
    if (client.authMethod === "none") return secret ? fail() : client;
    if (!secret || !client.secretHash || !safeEqual(sha256hex(secret), client.secretHash)) return fail();
    if ((client.authMethod === "client_secret_basic") !== basic) return fail();
    return client;
  }

  // ---------------------------------------------------------------- authorize (the person's pages)

  function redirectTo(base: string, params: Record<string, string | null>, status = 302, headers: Record<string, string> = {}): Response {
    const u = new URL(base);
    for (const [k, v] of Object.entries(params)) if (v !== null) u.searchParams.set(k, v);
    return new Response(null, { status, headers: { location: u.toString(), "cache-control": "no-store", ...headers } });
  }

  async function authorizeStart(c: Ctx): Promise<Response> {
    const q = c.url.searchParams;
    const keys = [...q.keys()];
    if (new Set(keys).size !== keys.length) return messagePage(c, "This link does not work", "The sign-in link from the assistant is not valid. Go back to the assistant and try again.");
    if (await limited(`authz:ip:${sha256hex(ipBucket(c.ip))}`, lim.authorizePerIpHour, 3_600_000)) return messagePage(c, "Too many tries", "Please wait an hour and try again.", 429);
    const client = await getClient(q.get("client_id") ?? "", c);
    // An unknown client or a redirect URI it did not register: show an error, never redirect (open redirector).
    if (!client || client.app !== c.host.id) return messagePage(c, "This link does not work", "The assistant is not registered on this site. Go back to the assistant and try again.");
    if (openAiUnavailable(c, client)) return messagePage(c, "Not available", "This assistant connection is not available on this site.", 403);
    const asked = q.get("redirect_uri");
    const redirectUri = asked ?? (client.redirectUris.length === 1 ? client.redirectUris[0]! : null);
    if (!redirectUri || !client.redirectUris.includes(redirectUri)) return messagePage(c, "This link does not work", "The assistant asked to return to an address it did not register.");
    const state = q.get("state");
    // A malformed request is an error page here, never a redirect (RFC 9700 4.11.2): open registration
    // would otherwise let anyone bounce a person from this site to any https page with no click.
    // Only the person's Cancel action redirects back with an error.
    const fail = (_error: string, description: string) => messagePage(c, "This link does not work", `The assistant sent a sign-in link this site cannot use (${description}). Go back to the assistant and try again.`, 400);
    if (q.get("response_type") !== "code") return fail("unsupported_response_type", "response_type must be code");
    const challengeIn = q.get("code_challenge");
    if (q.get("code_challenge_method") !== "S256" || !validChallenge(challengeIn)) return fail("invalid_request", "PKCE with code_challenge_method=S256 is required");
    const scopes = parseScopes(q.get("scope"), scopesOn(c.app.id));
    if (!scopes) return fail("invalid_scope", `Supported scopes: ${scopesOn(c.app.id).join(", ")}.`);
    const rawResource = q.get("resource");
    const resource = rawResource ? canonicalResource(rawResource, c) : resourceFor(c, client.surface);
    if (!resource) return fail("invalid_target", "resource must be this site's MCP endpoint");
    if (client.surface === "openai" && resource !== resourceFor(c, "openai")) return fail("invalid_target", "this client must use the /openai endpoint of the app");
    // login_hint, phone or any other person data in the URL is never read: the person types it on our page.
    // A second tab in this browser shares the first tab's token: the cookie holds one value, so a new one would end the first tab.
    const held = cookieValue(c.req.headers.get("cookie"), browserCookie(c.host, c.app.id));
    const browser = held && /^[A-Za-z0-9_-]{32,128}$/.test(held) ? held : randomToken();
    const r = {
      id: randomId(), browserHash: sha256hex(browser), clientId: client.id, app: c.app.id, redirectUri, state,
      codeChallenge: challengeIn, scopes, resource, e164: null, personId: null, step: "phone" as const, createdAt: now(), expiresAt: now() + ttl.requestMs,
    };
    await store.putAuthRequest(r);
    const cookie = `${browserCookie(c.host, r.app)}=${browser}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(ttl.requestMs / 1000)}${secureCookies(c.host) ? "; Secure" : ""}`;
    const response = await authorizeEntry(c, r, client, false);
    response.headers.append("set-cookie", cookie);
    return response;
  }

  async function readAuthorizationSession(c: Ctx) {
    try { return await o.platform.session?.(c.app.id, c.req, c.host.id); }
    catch { return "unavailable" as const; }
  }

  function signupClientAllowed(c: Ctx, r: AuthRequest, client: OAuthClient): boolean {
    const surfaceOffered = openAiOn(c) || (client.surface === "full" && r.resource === resourceFor(c, "full")
      && assistantOf(client) !== "chatgpt");
    return browserSignupAppAllowed(c.app.id, surfaceOffered, tokenCovers("check_status", r.scopes), tokenCovers("submit_profile", r.scopes))
      && !!o.platform.session && !!o.platform.signupEnrollment && !!o.platform.joinSignup;
  }

  async function discardUnusableSignupDraft(app: McpAppId, e164: string, personId: string | null): Promise<void> {
    if (!signupDraftAppEnabled(app)) return;
    const key = o.platform.phoneKey(e164);
    const status = personId === null ? "not_joined" : await o.platform.status(personId, app, key);
    const route = signupDraftClaimRoute(status, await o.platform.signupAgeAllowed(key, app, now()), await o.platform.grantIsBanned(key, personId));
    if (route === "DiscardDraft") await store.deleteSignupDrafts(key, app);
  }

  async function discardBannedSignupDrafts(app: McpAppId, e164: string, personId: string | null): Promise<void> {
    if (!signupDraftAppEnabled(app)) return;
    const key = o.platform.phoneKey(e164);
    if (signupDraftRefusedRoute(await o.platform.grantIsBanned(key, personId)) === "DiscardDraft") await store.deleteSignupDrafts(key, app);
  }

  async function settleSignupDraft(app: McpAppId, e164: string, signupResult: string): Promise<void> {
    if (signupDraftAppEnabled(app) && signupDraftAfterSignup(signupResult) === "DeleteDraft") await store.deleteSignupDrafts(o.platform.phoneKey(e164), app);
  }

  async function availableSignup(c: Ctx, who: SignedIn): Promise<BrowserSignup | undefined> {
    try { return await o.platform.signupEnrollment?.(c.app.id, who); }
    catch { return undefined; }
  }

  function currentConsentPage(c: Ctx, r: AuthRequest, client: OAuthClient, options: { unavailable?: boolean; canSignup?: boolean } = {}) {
    const redirect = new URL(r.redirectUri);
    return consentPage(c, r.id, client.name, redirect.host, redirect.origin, r.scopes, {
      ...options,
      ...(r.step === "enrolled" ? { signupSaved: true, signupApproval: signupFormProof(r, "approval") } : {}),
    });
  }

  async function verifiedConsentPage(c: Ctx, r: AuthRequest, client: OAuthClient, who: SignedIn): Promise<Response> {
    const canSignup = r.step === "consent" && signupClientAllowed(c, r, client) && !!await availableSignup(c, who);
    const response = currentConsentPage(c, r, client, { canSignup });
    if (who.setCookie) response.headers.append("set-cookie", who.setCookie);
    return response;
  }

  /** Retry the initial session check on this unadvanced request without making a new browser binding. */
  async function authorizeEntry(c: Ctx, r: AuthRequest, client: OAuthClient, retry: boolean): Promise<Response> {
    const expired = () => messagePage(c, "This page has expired", "Go back to the assistant and connect again.", 400);
    const page = { ...pageInitial, turnstileOn: !!o.turnstile };
    const answer = (reply: PageReply, respond: () => Response | Promise<Response>) => {
      const allowed = retry ? canRetryConnection({ ...page, view: "PleaseRetryView" }, reply) : canOpenPage(page, reply);
      return allowed ? respond() : expired();
    };
    const signedIn = await readAuthorizationSession(c);
    if (!requestIsLive(now(), r.expiresAt)) return expired();
    if (retry) {
      const current = await store.getAuthRequest(r.id);
      if (!current || !samePendingAuthPage(current, r, now())) return expired();
    }
    const entry = stepBrowser(browserInitial, {
      type: "chooseEntry",
      session: signedIn === "unavailable" ? "SessionUnavailable" : signedIn ? "SignedIn" : "SignedOut",
      cloudRequired: !signedIn && !!o.platform.cloudAuthorityRequired?.(c.app.id),
    });
    if (entry.phase === "SessionRetry") {
      return answer("ReplyRetryLater", () => browserUnavailable(c, `/oauth/retry?rid=${r.id}`));
    }
    if (signedIn && signedIn !== "unavailable") {
      const identity = stepBrowser(entry, {
        type: "recordBrowserIdentity",
        identity: "IdentityPermitted",
      });
      if (identity.phase !== "ShowingConsent") {
        if (!retry) await store.deleteAuthRequest(r.id);
        return answer("ReplyNotAvailable", () => messagePage(c, "Not available", "This account cannot use this assistant connection.", 403));
      }
      const verified = { ...r, e164: signedIn.e164, personId: signedIn.personId, step: "consent" as const };
      if (!await store.advanceAuthRequest(r, verified, now)) return expired();
      return answer("ReplyConsent", () => verifiedConsentPage(c, verified, client, signedIn));
    }
    if (entry.phase === "HandingOffToCloud") {
      const handoff = await o.platform.beginCloudOAuth?.(c.app.id, r.id);
      if (!handoff) {
        if (!retry) await store.deleteAuthRequest(r.id);
        return answer("ReplySignInUnavailable", () => messagePage(c, "Sign-in unavailable", "Go back to the assistant and try again later.", 503));
      }
      return answer("ReplyCloud", () => new Response(null, { status: 302, headers: { location: handoff.url, "cache-control": "no-store", "set-cookie": handoff.setCookie } }));
    }
    return answer("ReplyPhone", () => phonePage(c, r.id, { turnstileSiteKey: o.turnstile?.siteKey, redirectOrigin: new URL(r.redirectUri).origin, env }));
  }

  /** The live request of this browser (rid in the form, the cookie from the start). */
  async function liveRequest(c: Ctx, form: URLSearchParams) {
    const rid = form.get("rid") ?? "";
    const r = rid ? await store.getAuthRequest(rid) : undefined;
    if (!r) return undefined;
    const sameApp = r.app === c.app.id && canonicalResource(r.resource, c) === r.resource;
    const cookies = c.req.headers.get("cookie");
    const browser = cookieValue(cookies, browserCookie(c.host, r.app))
      ?? (c.host.id === r.app && !secureCookies(c.host) ? cookieValue(cookies, "mcp_auth") : undefined);
    if (!mayCompareBrowserDigest(sameApp, sameApp && requestIsLive(now(), r.expiresAt), !!browser) || !browser) return undefined;
    const bound = stepBrowser(browserInitial, { type: "bindBrowser", matchesDigest: safeEqual(sha256hex(browser), r.browserHash) });
    if (bound.phase !== "CheckingClient") return undefined;
    const client = await store.getClient(r.clientId);
    const flow = stepBrowser(bound, { type: "readBrowserClient", clientExists: !!client });
    return flow.phase === "BrowserBound" && client ? { r, client, flow } : undefined;
  }

  async function liveBrowserEntry(c: Ctx) {
    const rid = c.url.searchParams.get("rid") ?? "";
    if (c.url.searchParams.size !== 1 || !/^[A-Za-z0-9_-]{22}$/.test(rid)) return;
    const live = await liveRequest(c, c.url.searchParams);
    if (live && browserEntryMayResume(live.flow, storedPageOf(live.r.step), !!live.r.e164)) return live;
  }

  function validBrowserEntry(c: Ctx, r: AuthRequest, client: OAuthClient): boolean {
    return client.app === c.host.id && client.redirectUris.includes(r.redirectUri) && !!canonicalResource(r.resource, c)
      && (client.surface !== "openai" || r.resource === resourceFor(c, "openai"))
      && validChallenge(r.codeChallenge) && !openAiUnavailable(c, client);
  }

  function validFinishSignupEntry(c: Ctx, r: AuthRequest, client: OAuthClient): boolean {
    return isFinishSignupRequest(r) && client.app === c.host.id && !!canonicalResource(r.resource, c)
      && (client.surface !== "openai" || r.resource === resourceFor(c, "openai"))
      && !openAiUnavailable(c, client);
  }

  async function mintFinishSignupUrl(c: Ctx, grant: Grant, client: OAuthClient): Promise<string | undefined> {
    if (usesCloudGrantAuthority(grant) || !store.claimAuthRequestBrowser || !store.attachGrantPerson) return undefined;
    const at = now();
    if (grant.revokedAt !== null || grant.expiresAt <= at) return undefined;
    const reqDraft: AuthRequest = {
      id: randomId(),
      browserHash: "",
      clientId: grant.clientId,
      app: grant.app,
      redirectUri: FINISH_SIGNUP_REDIRECT_URI,
      state: null,
      codeChallenge: grant.id,
      scopes: [...grant.scopes],
      resource: grant.resource,
      e164: null,
      personId: grant.personId,
      step: "phone",
      createdAt: at,
      expiresAt: Math.min(at + ttl.requestMs, grant.expiresAt),
    };
    if (!signupClientAllowed(c, reqDraft, client)) return undefined;
    await store.putAuthRequest(reqDraft);
    return `${c.issuer}/oauth/finish-signup?t=${reqDraft.id}`;
  }

  async function authorizeFinishSignup(c: Ctx): Promise<Response> {
    const expired = () => messagePage(c, "This page has expired", "Go back to the assistant and request a new signup link.", 400);
    if (await limited(`authz:ip:${sha256hex(ipBucket(c.ip))}`, lim.authorizePerIpHour, 3_600_000)) {
      return messagePage(c, "Too many tries", "Please wait an hour and try again.", 429);
    }
    const token = c.url.searchParams.get("t") ?? "";
    if (c.url.searchParams.size !== 1 || !/^[A-Za-z0-9_-]{22}$/.test(token) || !store.claimAuthRequestBrowser) return expired();
    const raw = await store.getAuthRequest(token);
    if (!raw || !isFinishSignupRequest(raw) || raw.app !== c.app.id || canonicalResource(raw.resource, c) !== raw.resource || !requestIsLive(now(), raw.expiresAt)) {
      return expired();
    }
    const [grant, client] = await Promise.all([store.getGrant(raw.codeChallenge), store.getClient(raw.clientId)]);
    if (!grant || grant.revokedAt !== null || grant.expiresAt <= now() || grant.app !== c.app.id || usesCloudGrantAuthority(grant)
      || !client || !validFinishSignupEntry(c, raw, client) || !signupClientAllowed(c, raw, client)) {
      return expired();
    }
    const held = cookieValue(c.req.headers.get("cookie"), browserCookie(c.host, raw.app));
    const browser = held && /^[A-Za-z0-9_-]{32,128}$/.test(held) ? held : randomToken();
    const r = await store.claimAuthRequestBrowser(raw.id, sha256hex(browser), now());
    if (!r) return expired();
    const cookie = `${browserCookie(c.host, r.app)}=${browser}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(ttl.requestMs / 1000)}${secureCookies(c.host) ? "; Secure" : ""}`;
    const signedIn = await readAuthorizationSession(c);
    if (signedIn === "unavailable") {
      await store.deleteAuthRequest(r.id);
      return browserUnavailable(c);
    }
    if (signedIn) {
      const key = o.platform.phoneKey(signedIn.e164);
      if (key !== grant.phoneKey || signedIn.personId !== grant.personId) {
        await store.deleteAuthRequest(r.id);
        return messagePage(c, "Not allowed", "This browser is signed in with a different phone number. Open this link in a private window to verify your own number.", 403);
      }
      await discardUnusableSignupDraft(c.app.id, signedIn.e164, signedIn.personId);
      const enrollment = await availableSignup(c, signedIn);
      if (!enrollment) {
        await store.deleteAuthRequest(r.id);
        return messagePage(c, "Already signed in", "Go back to the assistant and check your status.", 400);
      }
      const verified: AuthRequest = { ...r, e164: signedIn.e164, personId: signedIn.personId, step: "consent" };
      if (!await store.advanceAuthRequest(r, verified, now)) return expired();
      const prefill = await signupPrefillFor(c, verified, signedIn);
      const availableLanes = domainsOn(requestSurface(client, verified, c), c.app.id);
      const selectedLanes = prefill?.domains?.filter(d => availableLanes.includes(d));
      const response = signupPage(c, verified.id, {
        ...enrollment,
        signupView: signupFormProof(verified, "signup"),
        prefill,
        availableLanes,
        ...(selectedLanes ? { selectedLanes } : {}),
      });
      response.headers.append("set-cookie", cookie);
      if (signedIn.setCookie) response.headers.append("set-cookie", signedIn.setCookie);
      return response;
    }
    if (o.platform.cloudAuthorityRequired?.(c.app.id)) {
      await store.deleteAuthRequest(r.id);
      return messagePage(c, "Sign-in unavailable", "Go back to the assistant and try again later.", 503);
    }
    const response = phonePage(c, r.id, { turnstileSiteKey: o.turnstile?.siteKey, env });
    response.headers.append("set-cookie", cookie);
    return response;
  }

  async function authorizeRetry(c: Ctx): Promise<Response> {
    const live = await liveBrowserEntry(c);
    if (!live) return messagePage(c, "This page has expired", "Go back to the assistant and connect again.", 400);
    const { r, client } = live;
    if (!validBrowserEntry(c, r, client)) return messagePage(c, "This link does not work", "Go back to the assistant and connect again.", 400);
    return authorizeEntry(c, r, client, true);
  }

  /** Resume only the same browser's unexpired request; consent is still a separate POST. */
  async function authorizeCloudReturn(c: Ctx): Promise<Response> {
    // Initial session retry used this address on OTP apps before /oauth/retry.
    if (!o.platform.cloudAuthorityRequired?.(c.app.id)) return authorizeRetry(c);
    const live = await liveBrowserEntry(c);
    if (!live) return messagePage(c,"This page has expired","Go back to the assistant and connect again.",400);
    const { r, client, flow } = live;
    const expired = () => messagePage(c,"This page has expired","Go back to the assistant and connect again.",400);
    // spec/authorizationPages.md, "The return from Cloud sign-in and the retry link resume the same request": each reply passes the generated guard first; a refused one gets "This page has expired".
    const answer = async (reply: PageReply, respond: () => Response | Promise<Response>) => (cloudReturnAllows(reply, !!o.turnstile) ? respond() : expired());
    if (!cloudReturnAllows("ReplyConsent", !!o.turnstile)) return expired();
    const form = stepBrowser(flow, { type: "readBrowserForm", page: storedPageOf(r.step), hasPhone: !!r.e164, form: "CloudReturn", approve: false });
    if (form.phase !== "CheckingIdentity") return expired();
    if (!validBrowserEntry(c, r, client)) return answer("ReplyLinkInvalid", () => messagePage(c, "This link does not work", "Go back to the assistant and connect again.", 400));
    const who = await readAuthorizationSession(c);
    const identity = stepBrowser(form, {
      type: "recordBrowserIdentity",
      identity: who === "unavailable" ? "IdentityUnavailable"
        : who ? "IdentityPermitted"
        : "IdentityRejected",
    });
    if (identity.phase === "SessionRetry") return answer("ReplyRetryLater",()=>browserUnavailable(c,c.url.pathname+c.url.search));
    if (identity.phase !== "ShowingConsent" || !who || who === "unavailable") return answer("ReplyConnectAgain",()=>messagePage(c,"Connect again","Return to your agent or text conversation and connect again.",403));
    return answer("ReplyConsent", async () => {
      const verified = { ...r, e164: who.e164, personId: who.personId, step: "consent" as const };
      if (!await store.advanceAuthRequest(r, verified, now)) return expired();
      return verifiedConsentPage(c, verified, client, who);
    });
  }

  const requestSurface = (client: OAuthClient, r: AuthRequest, c: Ctx): Surface =>
    (client.surface === "openai" || r.resource === resourceFor(c, "openai")) ? "openai" : "full";

  async function signupPrefillFor(c: Ctx, r: AuthRequest, who: SignedIn): Promise<(SignupPrefill & { domains?: DomainId[] }) | undefined> {
    const key = o.platform.phoneKey(who.e164);
    try {
      const ageAllowed = await o.platform.signupAgeAllowed(key, c.app.id, now());
      const fields = await store.useSignupPrefill({ clientId: r.clientId, app: c.app.id, phoneKey: key, personId: r.personId, ageAllowed }, now);
      return fields?.firstName
        ? { firstName: fields.firstName, ...(fields.homeCity ? { homeCity: fields.homeCity } : {}), ...(fields.domains !== undefined ? { domains: fields.domains } : {}) }
        : undefined;
    } catch { return undefined; }
  }

  async function authorizeSignup(c: Ctx): Promise<Response> {
    if (c.req.method !== "POST") return json(405, { error: "method_not_allowed" }, { allow: "POST" });
    if (!originOk(c)) return messagePage(c, "Not allowed", "This form must be sent from this site.", 403);
    const expired = () => messagePage(c, "This page has expired", "Go back to your assistant and connect again.", 400);
    const form = await readSignupForm(c.req);
    const live = form && await liveRequest(c, form);
    if (!form || !live) return expired();
    const { r, client, flow } = live;
    const stepUp = isFinishSignupRequest(r);
    if (!(stepUp ? validFinishSignupEntry(c, r, client) : validBrowserEntry(c, r, client)) || !signupClientAllowed(c, r, client) || !o.platform.joinSignup) return expired();
    const decision = form.get("decision");
    if (decision !== "open" && decision !== "join" && decision !== "skip") return expired();
    if (stepUp && decision === "open") return expired();
    const signupView = signupFormProof(r, "signup");
    const exactForm = safeEqual(form.get("signupView") ?? "", signupView);
    const storedPage: AuthPage = {
      ...pageInitial,
      view: storedStepView(r.step),
      codeSent: r.e164 !== null,
      consentSeen: r.step === "consent" || r.step === "enrolled",
    };
    const page = decision !== "open" && exactForm && canOpenSignup(storedPage, "ReplySignupForm")
      ? openSignup(storedPage, "ReplySignupForm")
      : storedPage;
    const allows = decision === "open" ? canOpenSignup : decision === "join" ? canSubmitSignup : canLeaveSignup;
    if (!allows(page, decision === "open" ? "ReplySignupForm" : "ReplyConsent")) return expired();

    const who = await readAuthorizationSession(c);
    if (who === "unavailable") return allows(page, "ReplySignupUnavailable") ? browserUnavailable(c) : expired();
    if (!who || !browserSignupOpenAllowed(flow, storedPageOf(r.step), !!r.e164,
      who.e164 === r.e164 && who.personId === r.personId, true)) {
      if (r.e164 !== null) await discardBannedSignupDrafts(c.app.id, r.e164, r.personId);
      return expired();
    }
    if (decision === "open" && r.step === "consent") await discardUnusableSignupDraft(c.app.id, who.e164, who.personId);
    if (decision === "skip") {
      if (stepUp) {
        await store.deleteAuthRequest(r.id);
        const clearCookie = `${browserCookie(c.host, r.app)}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secureCookies(c.host) ? "; Secure" : ""}`;
        const res = messagePage(c, "This page has expired", "Signup was cancelled. Go back to your assistant when you are ready.", 200);
        res.headers.append("set-cookie", clearCookie);
        return res;
      }
      return verifiedConsentPage(c, r, client, who);
    }
    const enrollment = await availableSignup(c, who);
    if (!enrollment || !requestIsLive(now(), r.expiresAt)) return expired();
    const availableLanes = domainsOn(requestSurface(client, r, c), c.app.id);
    const lanesUrl = `${c.app.links.site}/lanes`;
    const showSignup = (error?: string, prefill?: SignupPrefill, birthdateError?: string, selectedLanes?: readonly DomainId[]) => {
      if (!allows(page, decision === "open" ? "ReplySignupForm" : "ReplySignupRefused")) return expired();
      const response = signupPage(c, r.id, {
        ...enrollment,
        signupView,
        error,
        prefill,
        birthdateError,
        availableLanes,
        ...(selectedLanes !== undefined ? { selectedLanes } : {}),
      });
      if (who.setCookie) response.headers.append("set-cookie", who.setCookie);
      return response;
    };
    if (decision === "open") {
      const draft = await signupPrefillFor(c, r, who);
      const selectedLanes = draft?.domains?.filter(d => availableLanes.includes(d));
      return showSignup(undefined, draft, undefined, selectedLanes);
    }
    const sentCity = form.get("homeCity");
    const sent: SignupPrefill = { firstName: (form.get("firstName") ?? "").slice(0, 50), ...(isCity(sentCity) ? { homeCity: sentCity } : {}) };
    const domainsPresent = form.get("domainsPresent") === "1";
    let submittedDomains: DomainId[] | undefined;
    if (domainsPresent) {
      const rawDomains = form.getAll("domains");
      if (rawDomains.some(d => !isDomainId(d) || !availableLanes.includes(d))) {
        return showSignup("Select valid lanes for this app.", sent);
      }
      submittedDomains = [...new Set(rawDomains as DomainId[])];
    }

    const version = form.get("consentVersion");
    const offered = offerHandoff(browserSignupJoinAllowed(true, exactForm, form.get("smsConsent") === "yes", version === enrollment.consent.version));
    if (offered.phase !== "AwaitingPhoneConfirmation")
      return showSignup("Review and accept the current text message terms to continue.", sent, undefined, submittedDomains);
    const birthdate = form.get("birthdate") ?? "";
    const typedBirthdate = /^([0-9]{4})-([0-9]{2})-([0-9]{2})$/.exec(birthdate);
    const birth: CalendarDate | undefined = typedBirthdate
      ? { year: Number(typedBirthdate[1]), month: Number(typedBirthdate[2]), day: Number(typedBirthdate[3]) }
      : undefined;
    const today = calendarDateOfDay(signupClockDay(now()));
    if (!birth || !birthdateAccepted(birth, today)) return showSignup(undefined, sent, "Enter your birthday. It must be a real date, not after today.", submittedDomains);
    const cookieAttr = parseAttributionCookieHeader(c.req.headers.get("cookie"));
    const queryRawAttr: Record<string, string> = {};
    for (const [param, field] of [
      ["utm_source", "utmSource"],
      ["utm_medium", "utmMedium"],
      ["utm_campaign", "utmCampaign"],
      ["utm_content", "utmContent"],
      ["utm_term", "utmTerm"],
      ["qr", "qrBatch"],
      ["qr_batch", "qrBatch"],
      ["ref", "ref"],
    ] as const) {
      const val = c.url.searchParams.get(param)?.trim();
      if (val) queryRawAttr[field] = val;
    }
    const parsedQueryAttr = Object.keys(queryRawAttr).length > 0 ? parseAttribution(queryRawAttr) : undefined;
    const mergedMcpAttr: SignupAttribution | undefined =
      cookieAttr || (parsedQueryAttr && parsedQueryAttr !== "invalid")
        ? {
          ...(cookieAttr ?? {}),
          ...(parsedQueryAttr && parsedQueryAttr !== "invalid" ? parsedQueryAttr : {}),
          entrySurface: "mcp_oauth",
        }
        : undefined;
    const input = parseJoin({
      firstName: form.get("firstName"), birthdate,
      homeCity: form.get("homeCity"), consent: { sms: true, version },
      ...(submittedDomains !== undefined ? { domains: submittedDomains } : {}),
      ...(mergedMcpAttr ? { attribution: mergedMcpAttr } : {}),
    });
    if (!input) return showSignup("Enter your first name, birthday and home city.", sent, undefined, submittedDomains);
    const typedInvitation = form.get("invitation");
    const invitation = signupInvitation(c.app, typedInvitation);
    if ((enrollment.requiresInvitation || typedInvitation?.trim()) && !invitation) return showSignup("Enter a valid invitation for this app.", sent, undefined, submittedDomains);

    const pending = { ...r, step: "enrolling" as const, handoff: offered };
    if (!await store.advanceAuthRequest(r, pending, now)) return expired();
    try {
      const joined = await o.platform.joinSignup(c.app.id, who, input, invitation);
      await settleSignupDraft(c.app.id, who.e164, joined.ok ? "joined" : joined.error);
      if (!joined.ok) {
        const owner = await o.platform.login(who.e164);
        if (owner === "held" || owner.personId !== r.personId || !await store.advanceAuthRequest(pending, r, now)) return expired();
        if (joined.error === "under_age") {
          const response = showSignup(undefined, sent, "You can’t join this app with the birthday entered.", submittedDomains);
          if (r.personId === null) response.headers.append("set-cookie", `${browserCookie(c.host, r.app)}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secureCookies(c.host) ? "; Secure" : ""}`);
          response.headers.append("set-cookie", `${ATTRIBUTION_COOKIE_NAME}=; Path=/; SameSite=Lax; Max-Age=0${secureCookies(c.host) ? "; Secure" : ""}`);
          return response;
        }
        const error = joined.error === "invalid_invitation" || joined.error === "invite_only" ? "Enter a current invitation for this app."
          : joined.error === "consent_wording" ? "The text message terms changed. Open signup again to review them."
          : joined.error === "invalid_birthdate" ? INVALID_BIRTHDATE_MESSAGE
          : "We couldn’t finish signup. Return to the connection page or try again later.";
        return showSignup(error, sent, undefined, submittedDomains);
      }
      const member = joined.membership;
      const owner = await o.platform.login(who.e164);
      const current = await o.platform.status(member.personId, c.app.id, o.platform.phoneKey(who.e164));
      const sameApp = member.app === c.app.id && r.app === c.app.id;
      const sameOrNewOwner = r.personId === null || r.personId === member.personId;
      const currentOwner = owner !== "held" && owner.personId === member.personId;
      const eligibleEnrollment = member.review === null && browserSignupMemberAllowed(current);
      const confirmed = confirmHandoff(pending.handoff, {
        sameApp, ownerVerified: currentOwner && sameOrNewOwner, eligibleEnrollment, requestLive: requestIsLive(now(), r.expiresAt),
      });
      if (!browserSignupOwnerBindingAllowed(storedPageOf(pending.step), joined.created, sameApp, sameOrNewOwner, currentOwner, eligibleEnrollment)
        || confirmed.phase !== "AwaitingSignupGrant") return expired();
      if (stepUp) {
        const grant = await store.getGrant(r.codeChallenge);
        const phoneKey = o.platform.phoneKey(who.e164);
        const linked = !!grant && grant.app === c.app.id && grant.phoneKey === phoneKey
          && await store.attachGrantPerson?.(grant.id, member.personId, phoneKey, now());
        await store.deleteAuthRequest(r.id);
        const clearCookie = `${browserCookie(c.host, r.app)}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secureCookies(c.host) ? "; Secure" : ""}`;
        if (!linked) {
          const res = messagePage(c, "Connect again", "You're signed up, but your earlier assistant connection expired. Go back to your assistant and connect again.", 200);
          res.headers.append("set-cookie", clearCookie);
          if (who.setCookie) res.headers.append("set-cookie", who.setCookie);
          return res;
        }
        await reconcileAssistantSignal(await store.getGrant(grant.id));
        const res = signupCompletePage(c, { lanesUrl });
        res.headers.append("set-cookie", clearCookie);
        if (who.setCookie) res.headers.append("set-cookie", who.setCookie);
        return res;
      }
      const enrolled = { ...r, personId: member.personId, step: "enrolled" as const, handoff: confirmed };
      if (!await store.advanceAuthRequest(pending, enrolled, now)) return expired();
      return verifiedConsentPage(c, enrolled, client, who);
    } catch {
      // Ambiguous membership completion cannot approve this connection or infer ownership on retry.
      return allows(page, "ReplyConnectAgain")
        ? messagePage(c, "Connect again", "We couldn’t confirm signup. Check your membership before starting a new connection.", 503)
        : expired();
    }
  }

  async function authorizeStep(c: Ctx, step: PageForm): Promise<Response> {
    if (c.req.method !== "POST") return json(405, { error: "method_not_allowed" }, { allow: "POST" });
    if (!originOk(c)) return messagePage(c, "Not allowed", "This form must be sent from this site.", 403);
    const form = await readForm(c.req);
    const live = form && (await liveRequest(c, form));
    if (!form || !live) return messagePage(c, "This page has expired", "Go back to the assistant and connect again.");
    const { r, client, flow } = live;
    if (openAiUnavailable(c, client)) return messagePage(c, "Not available", "This assistant connection is not available on this site.", 403);
    const clearCookie = `${browserCookie(c.host, r.app)}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secureCookies(c.host) ? "; Secure" : ""}`;

    const approving = step === "consent" && form.get("decision") === "approve";
    const expired = () => messagePage(c, "This page has expired", "Go back to the assistant and connect again.");
    if (isFinishSignupRequest(r) && step === "consent") return expired();
    if (!browserSignupConsentAllowed(storedPageOf(r.step), safeEqual(form.get("signupApproval") ?? "", signupFormProof(r, "approval")))) return expired();
    // spec/authorizationPages.md: the page that sent this form, and the generated guard of the form in front of the route
    // and of each reply. A refused form or reply gets "This page has expired", the answer to a form that does not belong
    // to the stored request.
    const page = sentFrom(r, step, !!o.turnstile);
    const answer = async (reply: PageReply, respond: () => Response | Promise<Response>) => (formAllows(page, step, approving, reply) ? respond() : expired());
    if (!formAllows(page, step, approving, askedReply(step, approving))) return expired();

    const action = stepBrowser(flow, {
      type: "readBrowserForm", page: storedPageOf(r.step), hasPhone: !!r.e164, form: browserFormOf(step), approve: approving,
    });
    if (action.phase === "BrowserExpired") return expired();
    if (action.phase === "AlreadyVerified") return answer("ReplyAlreadySignedIn", () => messagePage(c, "Already signed in", "Go back to the previous page to finish."));

    if (action.phase === "ShowingPhone") {
      return answer("ReplyPhone", async () => {
        if (!await store.advanceAuthRequest(r, { e164: null, personId: null, step: "phone" }, now)) return expired();
        return phonePage(c, r.id, { turnstileSiteKey: o.turnstile?.siteKey, redirectOrigin: redirectOriginOf(r), env });
      });
    }

    if (action.phase === "StartingOtp") {
      const t0 = performance.now();
      const pad = async () => { const left = (o.minOtpStartMs ?? 700) - (performance.now() - t0); if (left > 0) await waitForMs(left); };
      const redirectOrigin = redirectOriginOf(r);
      if (step === "resend") {
        if (!r.e164) return expired();
        const sent = await o.platform.startOtp(c.app.id, r.e164, c.ip);
        await pad();
        stepBrowser(action, { type: "recordOtpSend", sent: sent.ok });
        const last4 = r.e164.slice(-4);
        const reply = sent.ok ? "ReplyCodeResent" : sent.error === "rate_limited" ? "ReplyCodeResendRateLimited" : "ReplyCodeResendFailed";
        return answer(reply, () => codePage(c, r.id, last4, { reply, redirectOrigin }));
      }
      const turnstile = o.turnstile;
      if (turnstile && !(await turnstile.verify(form.get("cf-turnstile-response") ?? undefined, c.ip, c.host.id))) {
        return answer("ReplyCheckFailed", () => phonePage(c, r.id, { reply: "ReplyCheckFailed", turnstileSiteKey: turnstile.siteKey, redirectOrigin, env }));
      }
      const e164 = o.platform.normalizePhone(form.get("phone"));
      if (!e164) return answer("ReplyPhoneInvalid", () => phonePage(c, r.id, { reply: "ReplyPhoneInvalid", turnstileSiteKey: o.turnstile?.siteKey, redirectOrigin, env }));
      const sent = await o.platform.startOtp(c.app.id, e164, c.ip);
      await pad();
      const next = stepBrowser(action, { type: "recordOtpSend", sent: sent.ok });
      if (next.phase !== "ShowingCode") {
        const reply = codeSendFailureReply(!sent.ok && sent.error === "rate_limited");
        return answer(reply, () => phonePage(c, r.id, { reply: phoneSendError(reply), turnstileSiteKey: o.turnstile?.siteKey, redirectOrigin, env }));
      }
      return answer("ReplyCode", async () => {
        if (!await store.advanceAuthRequest(r, { e164, personId: null, step: "code" }, now)) return expired();
        return codePage(c, r.id, e164.slice(-4), { redirectOrigin });
      });
    }

    if (action.phase === "VerifyingOtp" && r.e164) {
      const code = (form.get("code") ?? "").replace(/\s/g, "");
      const proof = stepBrowser(action, { type: "recordOtpVerification", verified: await o.platform.verifyOtp(c.app.id, r.e164, code, c.ip) });
      const last4 = r.e164.slice(-4);
      if (proof.phase !== "CheckingIdentity") return answer("ReplyCodeRejected", () => codePage(c, r.id, last4, { reply: "ReplyCodeRejected", redirectOrigin: redirectOriginOf(r) }));
      const who = await o.platform.login(r.e164);
      const identity = stepBrowser(proof, {
        type: "recordBrowserIdentity",
        identity: who !== "held" ? "IdentityPermitted" : "IdentityRejected",
      });
      if (identity.phase !== "ShowingConsent" || who === "held") {
        return answer("ReplyCheckNumber", async () => {
          await store.deleteAuthRequest(r.id);
          const res = messagePage(c, "We need to check this number", "We need to check this number before it can be used here. Please try again later, or email us for help.", 403);
          res.headers.append("set-cookie", clearCookie);
          return res;
        });
      }
      const e164 = r.e164;
      if (isFinishSignupRequest(r)) {
        const grant = await store.getGrant(r.codeChallenge);
        const key = o.platform.phoneKey(e164);
        if (!grant || grant.revokedAt !== null || grant.expiresAt <= now() || grant.app !== c.app.id
          || usesCloudGrantAuthority(grant) || grant.phoneKey !== key || grant.personId !== who.personId) {
          await store.deleteAuthRequest(r.id);
          const res = messagePage(c, "Not allowed", "That phone number does not match this assistant connection. Go back to your assistant and try again.", 403);
          res.headers.append("set-cookie", clearCookie);
          return res;
        }
        const verified = { ...r, e164, personId: who.personId, step: "consent" as const };
        if (!await store.advanceAuthRequest(r, verified, now)) return expired();
        const site = await o.platform.createSession?.(c.app.id, { e164, personId: who.personId }, c.host.id);
        await discardUnusableSignupDraft(c.app.id, e164, who.personId);
        const enrollment = await availableSignup(c, { e164, personId: who.personId });
        if (!enrollment) {
          await store.deleteAuthRequest(r.id);
          const res = messagePage(c, "Already signed in", "Go back to the assistant and check your status.", 400);
          res.headers.append("set-cookie", clearCookie);
          if (site) res.headers.append("set-cookie", site);
          return res;
        }
        const prefill = await signupPrefillFor(c, verified, { e164, personId: who.personId });
        const availableLanes = domainsOn(requestSurface(client, verified, c), c.app.id);
        const selectedLanes = prefill?.domains?.filter(d => availableLanes.includes(d));
        const res = signupPage(c, verified.id, {
          ...enrollment,
          signupView: signupFormProof(verified, "signup"),
          prefill,
          availableLanes,
          ...(selectedLanes ? { selectedLanes } : {}),
        });
        if (site) res.headers.append("set-cookie", site);
        return res;
      }
      return answer("ReplyConsent", async () => {
        const verified = { ...r, e164, personId: who.personId, step: "consent" as const };
        if (!await store.advanceAuthRequest(r, verified, now)) return expired();
        const res = await verifiedConsentPage(c, verified, client, { e164, personId: who.personId });
        const site = await o.platform.createSession?.(c.app.id, { e164, personId: who.personId }, c.host.id);
        if (site) res.headers.append("set-cookie", site);
        return res;
      });
    }

    if (action.phase === "CheckingConsentOwner" && r.e164) {
      const current = await o.platform.session?.(c.app.id, c.req, c.host.id);
      const owner = current === "unavailable" ? undefined : await o.platform.login(r.e164);
      const checked = stepBrowser(action, {
        type: "readConsentOwner",
        verdict: current === "unavailable" ? "CheckUnavailable"
          : sessionMatchesConsent(!!o.platform.session, current?.personId === r.personId, current?.e164 === r.e164)
            && owner && owner !== "held" && owner.personId === r.personId
            ? "CheckAccepted" : "CheckRejected",
      });
      if (checked.phase === "SessionRetry") return answer("ReplyConsentRetry", () => consentUnavailable(c, r, client));
      if (checked.phase !== "CheckingCloudGrant") {
        return answer("ReplyConnectAgain", async () => {
          await store.deleteAuthRequest(r.id);
          const response = messagePage(c, "Connect again", "Your account changed. Go back to your assistant and connect again.", 403);
          response.headers.append("set-cookie", clearCookie);
          return response;
        });
      }
      const required = o.platform.cloudAuthorityRequired?.(c.app.id);
      const authority = required ? await o.platform.cloudGrantAuthority?.(c.app.id, c.req, r.resource) : undefined;
      const readiness = stepBrowser(checked, {
        type: "readConsentAuthority",
        verdict: authority === "unavailable" ? "CheckUnavailable"
          : !required || (authority && authority.phoneKey === o.platform.phoneKey(r.e164)) ? "CheckAccepted" : "CheckRejected",
      });
      if (readiness.phase === "SessionRetry") return answer("ReplyConsentRetry", () => consentUnavailable(c, r, client));
      if (readiness.phase !== "ConsentReady" || authority === "unavailable")
        return answer("ReplyConnectAgain", () => messagePage(c, "Connect again", "Return to your agent or text conversation and connect again.", 403));
      // The gate in front of this route allowed ReplyApproved. The issuance can also answer "This page has expired",
      // the retry consent page or "Connect again"; each is an approve reply of the same consent page.
      const response = await finishAuthorization(c, { ...r, e164: r.e164 }, client, authority);
      if (current && current !== "unavailable" && current.setCookie) response.headers.append("set-cookie", current.setCookie);
      return response;
    }

    if (action.phase !== "ConsentDeclined") return expired();
    return answer("ReplyDeclined", async () => {
      // An approval that took the request first wins: the denial then has nothing to deny.
      if (!(await store.deleteAuthRequest(r.id))) return answer("ReplyExpired", expired);
      if (isFinishSignupRequest(r)) {
        const res = messagePage(c, "This page has expired", "Signup was cancelled. Go back to your assistant when you are ready.", 200);
        res.headers.append("set-cookie", clearCookie);
        return res;
      }
      await store.audit({ at: now(), kind: "consent_denied", clientId: client.id, grantId: null, app: c.app.id, detail: null });
      return redirectTo(r.redirectUri, { error: "access_denied", error_description: "Connection cancelled", state: r.state, iss: c.issuer }, 303, { "set-cookie": clearCookie });
    });
  }

  /** Validate Cloud authority before the atomic issuance so outages remain retryable. */
  async function finishAuthorization(c: Ctx, r: AuthRequest & { e164: string }, client: OAuthClient, authority?: Grant["cloudAuthority"]): Promise<Response> {
    const clearCookie = `${browserCookie(c.host, r.app)}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secureCookies(c.host) ? "; Secure" : ""}`;
    const issued = await issueConnectorGrant<Grant>(r, {
      now,
      makeGrant: at => ({
        id: `${authority ? "grant_cloud_" : "grant_"}${randomId()}`,
        clientId: client.id,
        app: c.app.id,
        phoneKey: o.platform.phoneKey(r.e164),
        personId: r.personId,
        scopes: r.scopes,
        resource: r.resource,
        createdAt: at,
        expiresAt: Math.min(at + ttl.grantMs, authority?.expiresAt ?? Infinity),
        revokedAt: null,
        ...(authority ? { cloudAuthority: authority } : {}),
      }),
      checkAuthority: cloudGrantCurrent,
      prepareIssuance: (grant, at) => {
        const code = randomToken("ntwc_");
        const record: AuthCode = {
          hash: sha256hex(code), grantId: grant.id, clientId: client.id, redirectUri: r.redirectUri,
          codeChallenge: r.codeChallenge, resource: r.resource, scopes: r.scopes,
          createdAt: at, expiresAt: at + ttl.codeMs, usedAt: null,
        };
        const audit = { at, clientId: client.id, grantId: grant.id, app: c.app.id };
        return {
          code,
          commit: (approvalAt, confirm) => store.commitConsentGrant(r.id, approvalAt, async approval => {
            if (!samePendingAuthPage(approval, r, now())) return false;
            if (approval.step === "enrolled") {
              if (!approval.handoff) return false;
              const owner = await o.platform.login(r.e164);
              const ownerMatches = r.personId !== null && owner !== "held" && owner.personId === r.personId;
              const memberAllowed = ownerMatches && r.personId !== null && browserSignupMemberAllowed(await o.platform.status(r.personId, c.app.id, grant.phoneKey));
              const recorded = grantHandoff(approval.handoff, grant.app === c.app.id && r.app === c.app.id, ownerMatches,
                memberAllowed && tokenCovers("submit_profile", grant.scopes) && grant.expiresAt > now());
              if (recorded?.phase !== "ReadyForSignupProfile") return false;
            }
            return confirm(approval);
          }, {
            grant, code: record,
            audit: [
              { ...audit, kind: "consent_granted", detail: r.scopes.join(" ") },
              { ...audit, kind: "code_issued", detail: null },
            ],
          }),
        };
      },
    });
    switch (issued.kind) {
      case "expired":
        return messagePage(c, "This page has expired", "Go back to the assistant and connect again.");
      case "retry":
        return consentUnavailable(c, r, client);
      case "denied":
        return messagePage(c, "Connect again", "This connection is no longer valid. Return to your agent or text conversation and connect again.", 403);
      case "issued":
        await reconcileAssistantSignal(issued.grant);
        return redirectTo(r.redirectUri, { code: issued.code, state: r.state, iss: c.issuer }, 303, { "set-cookie": clearCookie });
    }
  }

  // ---------------------------------------------------------------- token, revoke

  function tokenPair(client: OAuthClient, grant: Grant, scopes: Scope[], resource: string) {
    const at = now();
    const access = randomToken("ntwa_"), refresh = randomToken("ntwr_");
    const base = { grantId: grant.id, clientId: client.id, app: grant.app, resource, scopes, createdAt: at, revokedAt: null, rotatedAt: null };
    const tokens: readonly [Token, Token] = [
      { ...base, hash: sha256hex(access), kind: "access", expiresAt: Math.min(at + ttl.accessMs, grant.expiresAt) },
      { ...base, hash: sha256hex(refresh), kind: "refresh", expiresAt: Math.min(at + ttl.refreshMs, grant.expiresAt) },
    ];
    return { tokens, response: { access_token: access, token_type: "Bearer", expires_in: Math.floor(Math.min(ttl.accessMs, grant.expiresAt - at) / 1000), refresh_token: refresh, scope: scopes.join(" ") } };
  }

  async function checkTokenGrant(flow: TokenFlow, grantId: string, credentialExpiry: number, at: number) {
    const grant = await store.getGrant(grantId);
    const grantLive = !!grant && grant.revokedAt === null && !(grant.expiresAt <= at);
    const checked = stepToken(flow, { type: "readGrant", grantLive });
    if (!grant || !canReadAuthority(checked)) return { grant, flow: checked };
    const authority = tokenAuthority[await grantAuthorityCurrent(grant)];
    return { grant, flow: stepToken(checked, { type: "readAuthority", credentialLive: !(credentialExpiry <= now()), authority }) };
  }

  async function token(c: Ctx): Promise<Response> {
    if (c.req.method !== "POST") return json(405, { error: "method_not_allowed" }, { allow: "POST" });
    if (await limited(`token:ip:${sha256hex(ipBucket(c.ip))}`, lim.tokenPerIpMinute, 60_000)) return tooMany(60);
    const form = await readForm(c.req);
    if (!form) return json(400, { error: "invalid_request", error_description: "Send application/x-www-form-urlencoded with each parameter once." });
    const client = await authClient(c, form);
    if (client instanceof Response) return client;
    if (openAiUnavailable(c, client)) return json(401, { error: "invalid_client" });
    const bad = (error: string, d?: string) => json(400, { error, ...(d ? { error_description: d } : {}) });
    const refused = (flow: TokenFlow) => flow.phase === "RetryAuthority" ? temporarilyUnavailable() : bad(...tokenErrors[flow.reason]);
    const grantAppClosed = (grant: Grant) => {
      const app = apps[grant.app];
      return !app || !hostBindsApp(connectorApp[c.host.id], connectorApp[app.id]) || openAiUnavailable({ app, host: c.host }, client);
    };
    const at = now();
    const grantType = form.get("grant_type");

    if (grantType === "authorization_code") {
      const code = form.get("code") ?? "";
      const ac = code ? await store.getCode(sha256hex(code)) : undefined;
      const read = stepToken(tokenInitial, {
        type: "readCode", clientMatches: ac?.clientId === client.id, used: !!ac && ac.usedAt !== null, live: !!ac && !(ac.expiresAt <= at),
      });
      if (!ac) return refused(read);
      if (await limited(`token:grant:${ac.grantId}`, lim.tokenPerGrantMinute, 60_000)) return tooMany(60);
      if (read.phase === "RevokeGrant") {
        // OAuth 2.1 4.1.3: a second use of a code revokes what the first use issued.
        await revokeGrant(ac.grantId, at);
        await store.audit({ at, kind: "code_replay", clientId: client.id, grantId: ac.grantId, app: c.app.id, detail: "grant revoked" });
        return refused(read);
      }
      if (!canReadCodeBinding(read)) return refused(read);
      const redirectMatches = form.get("redirect_uri") === ac.redirectUri;
      const verifier = form.get("code_verifier");
      const verifierMatches = redirectMatches && validVerifier(verifier) && safeEqual(pkceS256(verifier), ac.codeChallenge);
      const res = form.get("resource");
      const binding = stepToken(read, {
        type: "readCodeBinding", redirectMatches, verifierMatches,
        resourceMatches: verifierMatches && (!res || servedResource(res, c)?.resource === ac.resource),
      });
      if (binding.phase !== "CheckingGrant") return refused(binding);
      const { grant, flow: authorized } = await checkTokenGrant(binding, ac.grantId, ac.expiresAt, at);
      if (!grant || authorized.phase !== "AwaitingConsumption") return refused(authorized);
      if (grantAppClosed(grant)) return json(401, { error: "invalid_client" });
      // The Cloud check may be slow: recheck expiry and atomically consume only after it succeeds.
      if (!codeCanBeConsumed(authorized, !(ac.expiresAt <= now()) && !(grant.expiresAt <= now()))) return refused(authorized);
      const pair = tokenPair(client, grant, ac.scopes, ac.resource);
      const result = await store.commitCodeExchange({ code: ac, grant, tokens: pair.tokens, now, audit: {
        kind: "token_issued", clientId: client.id, grantId: grant.id, app: grant.app, detail: ac.scopes.join(" "),
      } });
      const ready = stepToken(authorized, { type: "readCodeExchange", result });
      if (ready.phase === "RevokeGrant") {
        await revokeGrant(ac.grantId, now());
        await store.audit({ at: now(), kind: "code_replay", clientId: client.id, grantId: ac.grantId, app: grant.app, detail: "grant revoked" });
      }
      return ready.phase === "TokensReady" ? json(200, pair.response) : refused(ready);
    }

    if (grantType === "refresh_token") {
      const raw = form.get("refresh_token") ?? "";
      const t = raw ? await store.getToken(sha256hex(raw)) : undefined;
      if (t && await limited(`token:grant:${t.grantId}`, lim.tokenPerGrantMinute, 60_000)) return tooMany(60);
      const read = stepToken(tokenInitial, {
        type: "readRefresh", refreshMatches: !!t && t.kind === "refresh" && t.clientId === client.id && t.revokedAt === null && !(t.expiresAt <= at),
      });
      if (!t || read.phase !== "CheckingGrant") return refused(read);
      const { grant, flow: authorized } = await checkTokenGrant(read, t.grantId, t.expiresAt, at);
      if (!grant || !canReadRefreshBinding(authorized)) return refused(authorized);
      if (grantAppClosed(grant)) return json(401, { error: "invalid_client" });
      const scopeParam = form.get("scope");
      const asked = scopeParam === null || scopeParam.trim() === "" ? t.scopes : parseScopes(scopeParam, scopesOn(grant.app));
      const scopeAllowed = !!asked && asked.every(s => t.scopes.includes(s));
      const res = form.get("resource");
      const resourceMatches = scopeAllowed && (!res || servedResource(res, c)?.resource === t.resource);
      const refreshedAt = resourceMatches ? now() : at;
      const binding = stepToken(authorized, {
        type: "readRefreshBinding", scopeAllowed, resourceMatches,
        bothLive: resourceMatches && !(t.expiresAt <= refreshedAt) && !(grant.expiresAt <= refreshedAt),
      });
      if (!asked || !canRecordRotation(binding)) return refused(binding);
      const pair = tokenPair(client, grant, asked, t.resource);
      const result = await store.rotateRefresh({ refresh: t, grant, tokens: pair.tokens, now, audit: {
        kind: "token_refreshed", clientId: client.id, grantId: grant.id, app: grant.app, detail: asked.join(" "),
      } });
      const rotation = stepToken(binding, { type: "recordRotation", result });
      if (rotation.phase === "RevokeGrant") {
        // A refresh token used twice: someone else has a copy. End the whole grant.
        await revokeGrant(t.grantId, now());
        await store.audit({ at: now(), kind: "refresh_replay", clientId: client.id, grantId: t.grantId, app: t.app, detail: "grant revoked" });
        return refused(rotation);
      }
      return rotation.phase === "TokensReady" ? json(200, pair.response) : refused(rotation);
    }
    return bad("unsupported_grant_type");
  }

  async function revoke(c: Ctx): Promise<Response> {
    if (c.req.method !== "POST") return json(405, { error: "method_not_allowed" }, { allow: "POST" });
    if (await limited(`token:ip:${sha256hex(ipBucket(c.ip))}`, lim.tokenPerIpMinute, 60_000)) return tooMany(60);
    const form = await readForm(c.req);
    if (!form) return json(400, { error: "invalid_request" });
    const client = await authClient(c, form);
    if (client instanceof Response) return client;
    const raw = form.get("token") ?? "";
    const t = raw ? await store.getToken(sha256hex(raw)) : undefined;
    // RFC 7009 2.2: the same 200 for an unknown token.
    const effect = tokenRevocation(t?.clientId === client.id, t?.kind === "refresh");
    if (t && effect !== "NoChange") {
      const at = now();
      if (effect === "EndGrant") await revokeGrant(t.grantId, at);
      else await store.revokeToken(t.hash, at);
      await store.audit({ at, kind: "token_revoked", clientId: client.id, grantId: t.grantId, app: t.app, detail: effect === "EndGrant" ? "refresh: grant revoked" : "access" });
    }
    return new Response(null, { status: 200, headers: { "cache-control": "no-store" } });
  }

  // ---------------------------------------------------------------- the person's consent records

  /** The signed form binds one grant and its expiry to the confirmed browser session. */
  function consentRemovalMac(browserBinding: string, grant: Grant, until: number): string {
    return createHmac("sha256", browserBinding)
      .update(JSON.stringify(["connected-assistants-remove", grant.app, grant.phoneKey, grant.personId, grant.id, until]))
      .digest("base64url");
  }

  async function consents(c: Ctx, revokeOne: boolean): Promise<Response> {
    const siteIsHub = c.host.id === "ntwrk";
    const served = [c.host, ...Object.values(apps).filter(a => a.id !== c.host.id && consentsPageReadsSession(siteIsHub, false))];
    const signInFirst = () => messagePage(c, "Sign in first", "Connect this app in your agent and confirm your phone during authorization, then open this page again.", 401);
    type Session = { app: McpApp; who: SignedIn; owner: { app: McpAppId; phoneKey: string; personId: string | null } };
    const sessions: Session[] = [];
    for (const app of served) {
      const who = await readAuthorizationSession({ ...c, app });
      if (who === "unavailable") return browserUnavailable(c, "/oauth/consents");
      if (who) sessions.push({ app, who, owner: { app: app.id, phoneKey: o.platform.phoneKey(who.e164), personId: who.personId } });
    }
    if (!sessions.length) return signInFirst();
    const sessionOf = (app: McpAppId) => sessions.find(s => s.app.id === app);
    const owns = (s: Session, grant: Grant, at: number) => browserOwnsLiveGrant(grant.app === s.owner.app, grant.phoneKey === s.owner.phoneKey,
      grant.personId === s.owner.personId, grant.revokedAt === null, at, grant.expiresAt);
    const withCookies = (response: Response) => {
      for (const s of sessions) if (s.who.setCookie) response.headers.append("set-cookie", s.who.setCookie);
      return response;
    };
    let removal: Extract<RemoveReply, "Removed" | "NothingRemoved"> | undefined;
    if (revokeOne) {
      if (c.req.method !== "POST") return json(405, { error: "method_not_allowed" }, { allow: "POST" });
      // A cross-site form cannot remove access for the person: the Origin must be this site.
      if (!originOk(c) || (c.req.headers.get("origin") === null && c.req.headers.get("sec-fetch-site") !== "same-origin")) return messagePage(c, "Not allowed", "This form must be sent from this site.", 403);
      const form = await readForm(c.req);
      const id = form?.get("grant");
      const grant = id ? await store.getGrant(id) : undefined;
      const s = grant ? sessionOf(grant.app) : undefined;
      const proof = /^([0-9]{1,15})\.([A-Za-z0-9_-]{43})$/.exec(form?.get("confirmation") ?? "");
      const until = proof ? Number(proof[1]) : 0;
      const sessionHash = s?.who.browserBinding;
      const proves = (binding?: string) => !!(grant && proof && binding && safeEqual(proof[2]!, consentRemovalMac(binding, grant, until)));
      const matches = browserRemovalProofMatches(!!sessionHash, proves(sessionHash), proves(s?.who.rotatedFromBrowserBinding));
      const currentOwner = !!s && matches && s.who.personId === await o.platform.personForKey(s.owner.phoneKey);
      const at = now();
      removal = "NothingRemoved";
      if (grant && s && sessionHash && removalFormMayRevoke(currentOwner && owns(s, grant, at), matches, at, until)
        && await revokeGrant(grant.id, at, { ...s.owner, e164: s.who.e164, sessionHash, confirmationEndsAt: until, now })) {
        await store.audit({ at: now(), kind: "consent_revoked", clientId: grant.clientId, grantId: grant.id, app: grant.app, detail: "by the person" });
        removal = "Removed";
      }
    }
    const startedAt = now();
    const candidates = (await Promise.all(sessions.map(async s =>
      (await store.grantsFor(s.owner.phoneKey, s.owner.app, startedAt)).filter(grant => owns(s, grant, startedAt))))).flat();
    const checked = new Map(await Promise.all(candidates.map(async grant => {
      const [authority, client] = await Promise.all([
        usesCloudGrantAuthority(grant) ? cloudGrantCurrent(grant) : "valid" as const,
        store.getClient(grant.clientId),
      ]);
      return [grant.id, { authority, clientName: client?.name ?? null }] as const;
    })));
    const current: Array<{ s: Session; grants: Grant[] }> = [];
    for (const s of sessions) {
      const grants = candidates.some(g => g.app === s.owner.app) ? await store.grantsFor(s.owner.phoneKey, s.owner.app, now()) : [];
      if (s.who.personId === await o.platform.personForKey(s.owner.phoneKey)) current.push({ s, grants });
    }
    if (!current.length) return signInFirst();
    const appName = (grant: Grant) => apps[grant.app]?.name ?? grant.app;
    const label = (grant: Grant, name: string | null) =>
      grantCardNamesItsApp(siteIsHub)
        ? (name !== null ? `${name} (${appName(grant)})` : `${UNNAMED_HUB_APP_PREFIX}${appName(grant)}`)
        : name;
    const at = now();
    const grants: Array<Grant & { clientName: string | null }> = [];
    for (const { s, grants: live } of current) {
      for (const grant of live) {
        const check = checked.get(grant.id);
        if (!check) continue;
        const visibility = browserGrantVisibility(owns(s, grant, at), check.authority);
        if (visibility === "RetryBrowserGrantList") return withCookies(browserUnavailable(c, "/oauth/consents", removalListRetry(removal ?? "") === "RemovedListUnavailable"));
        if (visibility === "ShowBrowserGrant") grants.push({ ...grant, clientName: label(grant, check.clientName) });
      }
    }
    const selected = revokeOne ? undefined : grants.find(grant => grant.id === c.url.searchParams.get("remove"));
    const binding = selected ? sessionOf(selected.app)?.who.browserBinding : undefined;
    const until = selected ? removalConfirmationEndsAt(at, selected.expiresAt) : 0;
    const confirmation = selected && binding ? {
      grantId: selected.id, proof: `${until}.${consentRemovalMac(binding, selected, until)}`,
    } : undefined;
    return withCookies(consentsPage(c, grants, ms => new Date(ms).toISOString().slice(0, 10), { removal, confirmation, lanesUrl: `${c.host.links.site}/lanes` }));
  }

  // ---------------------------------------------------------------- metadata

  function asMetadata(c: Ctx) {
    const i = c.issuer;
    return {
      issuer: i,
      authorization_endpoint: `${i}/oauth/authorize`,
      token_endpoint: `${i}/oauth/token`,
      registration_endpoint: `${i}/oauth/register`,
      revocation_endpoint: `${i}/oauth/revoke`,
      response_types_supported: ["code"],
      response_modes_supported: ["query"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none", "client_secret_basic", "client_secret_post"],
      revocation_endpoint_auth_methods_supported: ["none", "client_secret_basic", "client_secret_post"],
      scopes_supported: scopesOn(c.app.id),
      authorization_response_iss_parameter_supported: true,
      client_id_metadata_document_supported: !!o.cimdFetch,
      service_documentation: `${i}/SKILL.md`,
    };
  }
  function prMetadata(c: Ctx, surface: Surface) {
    return {
      resource: resourceFor(c, surface),
      authorization_servers: [c.issuer],
      scopes_supported: scopesOn(c.app.id),
      bearer_methods_supported: ["header"],
      resource_name: `${c.app.name} (powered by The Network)`,
      resource_documentation: c.app.id === c.host.id ? `${c.issuer}/SKILL.md` : `${c.app.links.site}/SKILL.md`,
    };
  }

  // ---------------------------------------------------------------- the MCP endpoint

  async function bearer(c: Ctx, resource: string): Promise<Authed | null | "invalid" | "unavailable"> {
    const h = c.req.headers.get("authorization");
    if (!h) return null;
    const m = /^Bearer +([A-Za-z0-9\-._~+/]+=*)$/i.exec(h);
    if (!m) return "invalid";
    const at = now();
    const t = await store.getToken(sha256hex(m[1]!));
    if (!t || t.kind !== "access" || t.revokedAt !== null || t.expiresAt <= at || t.resource !== resource
      || !grantServesApp(connectorApp[t.app], connectorApp[c.app.id])) return "invalid";
    const [grant, client] = await Promise.all([store.getGrant(t.grantId), store.getClient(t.clientId)]);
    if (!grant || grant.revokedAt !== null || grant.expiresAt <= at || !client) return "invalid";
    // spec/oauthTokenLifecycle.md, "The request needs current grant authority and must stay within its consent"
    const current = tokenAuthority[await grantAuthorityCurrent(grant)];
    const authority = accessTokenAuthority(!(t.expiresAt <= now() || grant.expiresAt <= now()), current);
    if (authority === "Invalid") return "invalid";
    if (authority === "Unavailable") return "unavailable";
    return { token: t, grant, client };
  }

  async function grantAuthorityCurrent(grant: Grant): Promise<"valid" | "invalid" | "unavailable"> {
    // spec/connectorTools.md, "A grant that no longer belongs to the phone's person ends the connection"
    const owner = await checkGrantOwner(o.platform, grant);
    if (owner === "GrantOwnerUnavailable") return "unavailable";
    if (owner === "GrantOwnerHeld") return "invalid";
    if (owner === "GrantOwnerChanged") {
      try { await revokeGrantWithAudit(grant, now(), "the number or its person changed"); } catch { return "unavailable"; }
      return "invalid";
    }
    return cloudGrantCurrent(grant);
  }

  function usesCloudGrantAuthority(grant: Grant): boolean {
    return grant.id.startsWith("grant_cloud_") || grant.cloudAuthority != null;
  }

  async function cloudGrantCurrent(grant: Grant): Promise<"valid" | "invalid" | "unavailable"> {
    // spec/oauthTokenLifecycle.md, "The request needs current grant authority and must stay within its consent"
    let banned: boolean;
    try { banned = await o.platform.grantIsBanned(grant.phoneKey, grant.personId); } catch { return "unavailable"; }
    if(banned)return "invalid";
    if(!usesCloudGrantAuthority(grant))return "valid";
    const authority=grant.cloudAuthority;
    if(!authority || grant.expiresAt<=now() || grant.expiresAt>authority.expiresAt || authority.expiresAt<=now())return "invalid";
    if(!o.platform.validateCloudGrant)return "unavailable";
    let status:"valid"|"invalid"|"unavailable";
    try{status=await o.platform.validateCloudGrant(grant);}catch{status="unavailable";}
    // A failed transport never extends sealed authority, even if it expired during validation.
    return grant.expiresAt>now() && authority.expiresAt>now()?status:"invalid";
  }

  function browserUnavailable(c: Ctx, retryPath?: string, accessRemoved = false): Response {
    const text = accessRemoved
      ? "Access removed. We can’t check your other connections right now. Try again shortly."
      : "We can’t check your connection right now. Try again shortly, or return to your agent or text conversation.";
    const response = messagePage(c, "Please try again", text, accessRemoved ? 200 : 503, retryPath);
    if (!accessRemoved) response.headers.set("retry-after", "5");
    return response;
  }

  function consentUnavailable(c:Ctx,r:AuthRequest,client:OAuthClient):Response {
    const response = currentConsentPage(c, r, client, { unavailable: true });
    response.headers.set("retry-after","5");return response;
  }

  function temporarilyUnavailable(): Response {
    return json(503,{error:"temporarily_unavailable",error_description:"Your connection cannot be checked right now. Please try again shortly."},{"retry-after":"5"});
  }

  async function mcp(c: Ctx, pathSurface: Surface): Promise<Response> {
    const resource = resourceFor(c, pathSurface);
    const cors: Record<string, string> = {};
    const origin = c.req.headers.get("origin");
    if (origin && (origin === c.issuer || o.allowedOrigins?.includes(origin))) Object.assign(cors, { "access-control-allow-origin": origin, "access-control-expose-headers": "WWW-Authenticate", vary: "Origin" });
    if (!originOk(c, o.allowedOrigins)) return json(403, rpcError(null, -32600, "Origin not allowed"));
    if (c.req.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: { ...cors, "access-control-allow-methods": "POST, OPTIONS", "access-control-allow-headers": "Authorization, Content-Type, Accept, MCP-Protocol-Version, Mcp-Method, Mcp-Name, Mcp-Session-Id", "access-control-max-age": "600" } });
    }
    // 2026-07-28: no GET stream and no sessions. Legacy session ids are ignored, never minted.
    if (c.req.method !== "POST") return json(405, rpcError(null, -32600, "Method not allowed. Use POST."), { allow: "POST, OPTIONS", ...cors });
    const out = (status: number, body: unknown, headers: Record<string, string> = {}) => json(status, body, { ...cors, ...headers });
    const address = sha256hex(ipBucket(c.ip));
    const tooManyRequests = () => out(429, rpcError(null, -31029, "Too many requests"), { "retry-after": "60" });
    if (await limited(`mcp:ceiling:${address}`, lim.mcpIpCeilingMinute, 60_000)) return tooManyRequests();
    const auth = await bearer(c, resource);
    const verified = auth !== null && typeof auth === "object";
    const limitKey = connectorLimitKey(verified);
    if (limitKey === "GrantLimitKey" && verified
      ? await limited(`mcp:grant:${auth.grant.id}`, lim.mcpPerGrantMinute, 60_000)
      : await limited(`mcp:ip:${address}`, lim.mcpPerIpMinute, 60_000)) return tooManyRequests();
    if (auth === "unavailable")return out(503,rpcError(null,-32603,"Your connection cannot be checked right now. Please try again shortly."),{"retry-after":"5"});
    if (auth === "invalid") return out(401, rpcError(null, -31401, "The access token is not valid here"), { "www-authenticate": challenge(resource, { error: "invalid_token", error_description: "The access token is invalid, expired or for another resource" }) });
    const surface: Surface = pathSurface === "openai" || auth?.client.surface === "openai" ? "openai" : "full";
    if (auth && openAiUnavailable(c, auth.client)) return out(404, rpcError(null, -32601, "Not available"));

    const text = await readCappedText(c.req, 65_536);
    if (text === "too_large") return out(413, rpcError(null, -32600, "Request too large"));
    let msg: any;
    try { msg = JSON.parse(text); } catch { return out(400, rpcError(null, -32700, "Parse error")); }
    if (Array.isArray(msg)) return out(400, rpcError(null, -32600, "Batches are not supported"));
    if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") return out(400, rpcError(msg?.id, -32600, "Invalid request"));
    const isNotification = !("id" in msg);
    const id = msg.id;
    if (!isNotification && (id === null || (typeof id !== "string" && typeof id !== "number"))) return out(400, rpcError(null, -32600, "The id must be a string or a number"));
    const params = msg.params && typeof msg.params === "object" && !Array.isArray(msg.params) ? msg.params : {};
    const meta = params._meta && typeof params._meta === "object" ? params._meta : {};
    const headerVersion = c.req.headers.get("mcp-protocol-version");
    const modern = msg.method !== "initialize" && typeof meta[META_VERSION] === "string";

    if (modern) {
      const v = meta[META_VERSION] as string;
      if (headerVersion !== v) return out(400, rpcError(id, -32020, `Header mismatch: MCP-Protocol-Version must equal the request's protocolVersion (${v})`));
      if (!(MODERN_PROTOCOLS as readonly string[]).includes(v)) return out(400, rpcError(id, -32022, "Unsupported protocol version", { supported: [...MODERN_PROTOCOLS, ...LEGACY_PROTOCOLS], requested: v }));
      if (c.req.headers.get("mcp-method") !== msg.method) return out(400, rpcError(id, -32020, "Header mismatch: Mcp-Method must equal the request method"));
      if (["tools/call", "resources/read", "prompts/get"].includes(msg.method)) {
        const want = msg.method === "resources/read" ? params.uri : params.name;
        if (decodeHeaderValue(c.req.headers.get("mcp-name")) !== want) return out(400, rpcError(id, -32020, "Header mismatch: Mcp-Name must equal the requested name"));
      }
      if (isNotification) return new Response(null, { status: 202, headers: cors });
      if (!meta[META_CAPS] || typeof meta[META_CAPS] !== "object") return out(400, rpcError(id, -32602, `Invalid params: _meta["${META_CAPS}"] is required`));
    } else {
      if (headerVersion !== null && !(LEGACY_PROTOCOLS as readonly string[]).includes(headerVersion) && msg.method !== "initialize") {
        return out(400, rpcError(id, -32022, "Unsupported protocol version", { supported: [...MODERN_PROTOCOLS, ...LEGACY_PROTOCOLS], requested: headerVersion }));
      }
      if (isNotification) return new Response(null, { status: 202, headers: cors });
    }

    const result = (r: Record<string, unknown>) => out(200, { jsonrpc: "2.0", id, result: modern ? { resultType: "complete", ...r, _meta: { ...(r._meta as object | undefined), "io.modelcontextprotocol/serverInfo": SERVER_INFO } } : r });
    const host = c.app;
    // spec/connectorTools.md, "A connection binds to one host on one surface"
    if (!configuredHostServes(connectorSurface[surface], connectorApp[host.id], openAiOn(c))) {
      return out(404, rpcError(id, -32601, "Not available"));
    }

    switch (msg.method) {
      case "initialize": {
        const asked = typeof params.protocolVersion === "string" ? params.protocolVersion : "";
        const protocolVersion = (LEGACY_PROTOCOLS as readonly string[]).includes(asked) ? asked : LEGACY_PROTOCOLS[0];
        return result({ protocolVersion, capabilities: { tools: { listChanged: false } }, serverInfo: SERVER_INFO, instructions: toolInstructions(apps, surface, host, c.host) });
      }
      case "server/discover":
        return result({ supportedVersions: [...MODERN_PROTOCOLS, ...LEGACY_PROTOCOLS], capabilities: { tools: { listChanged: false } }, instructions: toolInstructions(apps, surface, host, c.host) });
      case "ping":
        return result({});
      case "tools/list":
        return result({ tools: toolDefs(apps, surface, host, c.host) });
      case "tools/call": {
        const name = params.name;
        if (!(TOOL_NAMES as readonly string[]).includes(name)) return out(200, { jsonrpc: "2.0", id, result: { ...(modern ? { resultType: "complete" } : {}), content: [{ type: "text", text: "Unknown tool." }], isError: true } });
        const tool = name as ToolName;
        const need = TOOL_SCOPE[tool];
        let profileReservation: { bucket: string; at: number } | undefined;
        if (need) {
          const scopeChallenge = challenge(resource, {
            ...(auth || need === "profile:read" || need === "photos:use" ? { scope: need } : {}),
            ...(auth ? { error: "insufficient_scope", error_description: `This tool needs ${need}` } : {}),
          });
          // spec/connectorTools.md, "Public tools need no sign-in": a member tool needs a grant that covers its scope.
          if (!auth || !tokenCovers(tool, auth.token.scopes)) {
            // ChatGPT reads the challenge from the tool result; other clients get the HTTP status (MCP authorization, step-up).
            if (surface === "openai") return result({ content: [{ type: "text", text: "The person must sign in on the site and allow access first." }], isError: true, _meta: { "mcp/www_authenticate": [scopeChallenge] } });
            return auth
              ? out(403, rpcError(id, -31403, "Insufficient scope"), { "www-authenticate": scopeChallenge })
              : out(401, rpcError(id, -31401, "Sign-in required"), { "www-authenticate": scopeChallenge });
          }
          if (await limited(`status:grant:${auth.grant.id}`, lim.statusPerGrantMinute, 60_000)) return out(429, rpcError(id, -31029, "Too many requests"), { "retry-after": "60" });
          const args = checkArgs(tool, params.arguments, [], host);
          if (!canCallTool(connectionOf(host, surface, auth.token.scopes), tool)) {
            const text = tool === "prepare_signup" && !args.ok ? args.message : "The person must sign in on the site and allow access first.";
            return result({ content: [{ type: "text", text }], isError: true });
          }
          // A profile is a few messages a day at most (each one reaches the member's own app as a text).
          // Only a well-formed profile counts (a refused one never reaches the app). Reserve the slot
          // atomically here, then release it below when the call saves or sends nothing.
          if ((tool === "submit_profile" || tool === "prepare_signup" || tool === "set_availability" || tool === "set_red_lines" || tool === "manage_domains") && args.ok) {
            // spec/connectorTools.md, "within the daily limit": the earlier calls of this grant in the store's day.
            const bucket = `profile:grant:${auth.grant.id}`;
            const at = now();
            const sentToday = Math.min((await store.hit(bucket, PROFILE_DAY_MS, at)) - 1, profileDailyCap);
            if (profileLimitReached(sentToday)) {
              await store.releaseHit?.(bucket, PROFILE_DAY_MS, at);
              return out(429, rpcError(id, -31029, "Too many profiles today"), { "retry-after": "3600" });
            }
            profileReservation = { bucket, at };
          }
        }
        let outcome: ToolOutcome;
        try {
          outcome = await callTool(tool, params.arguments, {
            apps, surface, host, hooks: o.platform, grant: auth?.grant ?? null, scopes: auth?.token.scopes ?? [], store, now: now(), log,
            assistant: auth ? assistantOf(auth.client) : undefined,
            mintFinishSignupUrl: auth ? () => mintFinishSignupUrl(c, auth.grant, auth.client) : undefined,
          });
        } catch (e) {
          if (profileReservation) await store.releaseHit?.(profileReservation.bucket, PROFILE_DAY_MS, profileReservation.at);
          throw e;
        }
        if (profileReservation) {
          const data = outcome.kind === "ok" && !Array.isArray(outcome.data) ? outcome.data as Record<string, unknown> : undefined;
          const counted = !!data && (
            (tool === "submit_profile" && data.submitted === true)
            || (tool === "prepare_signup" && data.prepared === true)
            || ((tool === "set_availability" || tool === "set_red_lines") && data.saved === true)
            || (tool === "manage_domains" && data.updated === true)
          );
          if (!counted) await store.releaseHit?.(profileReservation.bucket, PROFILE_DAY_MS, profileReservation.at);
        }
        if (outcome.kind === "profile_refusal" || ((need === "profile:read" || need === "photos:use" || (tool === "get_context" && auth?.token.scopes.includes("profile:read"))) && outcome.kind === "ok" && auth)) {
          const live = await bearer(c, resource);
          if (live === "unavailable") return out(503, rpcError(id, -32603, "Your connection cannot be checked right now. Please try again shortly."), { "retry-after": "5" });
          if (!auth || !live || live === "invalid" || live.grant.id !== auth.grant.id || !tokenCovers(tool, live.token.scopes))
            return out(401, rpcError(id, -31401, "The access token is not valid here"), { "www-authenticate": challenge(resource, { error: "invalid_token" }) });
        }
        const r = outcome.kind === "profile_refusal" ? await outcome.read() : outcome;
        log(`[mcp] ${host.id} ${surface} ${tool} ${r.kind}${auth ? ` grant=${auth.grant.id}` : ""}`);
        if (r.kind === "grant_unavailable") return out(503, rpcError(id, -32603, "Your connection cannot be checked right now. Please try again shortly."), { "retry-after": "5" });
        if (r.kind === "invalid_grant" || r.kind === "grant_held") {
          if (auth && r.kind === "invalid_grant") await revokeGrantWithAudit(auth.grant, now(), "the number or its person changed");
          return out(401, rpcError(id, -31401, "The access token is not valid here"), { "www-authenticate": challenge(resource, { error: "invalid_token" }) });
        }
        if (r.kind === "error") return result({ content: [{ type: "text", text: r.message }], isError: true });
        return result({ content: [{ type: "text", text: JSON.stringify(r.data) }], structuredContent: r.data, isError: false });
      }
    }
    return modern ? out(404, rpcError(id, -32601, "Method not found")) : out(200, rpcError(id, -32601, "Method not found"));
  }

  // ---------------------------------------------------------------- routing

  const PRM = "/.well-known/oauth-protected-resource";
  const AUTH_FORMS = new Set(["/oauth/authorize/phone", "/oauth/authorize/code", "/oauth/authorize/resend", "/oauth/authorize/change-phone", "/oauth/authorize/signup", "/oauth/authorize/consent", "/oauth/authorize/cancel"]);

  async function storedRequestApp(host: McpApp, rid: string | null | undefined): Promise<McpApp | undefined> {
    const stored = rid && /^[A-Za-z0-9_-]{22}$/.test(rid) ? await store.getAuthRequest(rid) : undefined;
    const app = stored ? apps[stored.app] : undefined;
    return app && hostBindsApp(connectorApp[host.id], connectorApp[app.id]) ? app : undefined;
  }

  async function requestApp(c: Ctx, p: string): Promise<{ app: McpApp; path: string } | null> {
    const own = { app: c.host, path: p };
    if (p === "/mcp" || p.startsWith("/mcp/") || p.startsWith(`${PRM}/mcp`)) {
      const meta = p.startsWith(PRM);
      const at = appAtPath(c.host.id, meta ? p.slice(PRM.length) : p);
      const app = at ? apps[at.app] : undefined;
      if (!at || !app) return null;
      const path = at.surface === "openai" ? "/mcp/openai" : "/mcp";
      return { app, path: meta ? `${PRM}${path}` : path };
    }
    if (p === "/oauth/authorize") {
      const raw = c.url.searchParams.get("resource");
      const served = raw ? servedResource(raw, c) : undefined;
      return served ? { app: apps[served.app]!, path: p } : own;
    }
    if (p === "/oauth/retry" || p === "/oauth/cloud-return") return { app: await storedRequestApp(c.host, c.url.searchParams.get("rid")) ?? c.host, path: p };
    if (p === "/oauth/finish-signup") return { app: await storedRequestApp(c.host, c.url.searchParams.get("t")) ?? c.host, path: p };
    if (AUTH_FORMS.has(p) && c.req.method === "POST") {
      if (!originOk(c)) return own;
      const parseForm = p === "/oauth/authorize/signup" ? readSignupForm : readForm;
      const form = await parseForm(c.req.clone());
      return { app: await storedRequestApp(c.host, form?.get("rid")) ?? c.host, path: p };
    }
    return own;
  }

  async function handle(req: Request, url: URL, peer?: string): Promise<Response> {
    const r = await resolve(req, peer);
    if (!r) return json(404, { error: "unknown_app" });
    const site: Ctx = { app: r.app, host: r.app, issuer: issuerOf(r.app), ip: r.ip, req, url };
    const bound = await requestApp(site, url.pathname.replace(/\/+$/, "") || "/");
    if (!bound) return json(404, { error: "not_found" });
    const c: Ctx = { ...site, app: bound.app };
    const p = bound.path;
    const pub = { "cache-control": "public, max-age=300", "access-control-allow-origin": "*" };
    const get = req.method === "GET" || req.method === "HEAD";
    if (req.method === "OPTIONS" && !p.startsWith("/mcp")) {
      return new Response(null, { status: 204, headers: { "access-control-allow-origin": "*", "access-control-allow-methods": "GET, POST, OPTIONS", "access-control-allow-headers": "Authorization, Content-Type, MCP-Protocol-Version", "access-control-max-age": "600" } });
    }
    switch (p) {
      case "/.well-known/oauth-authorization-server":
        return get ? json(200, asMetadata(c), pub) : json(405, { error: "method_not_allowed" });
      case "/.well-known/oauth-protected-resource":
      case "/.well-known/oauth-protected-resource/mcp":
        return get ? json(200, prMetadata(c, "full"), pub) : json(405, { error: "method_not_allowed" });
      case "/.well-known/oauth-protected-resource/mcp/openai":
        return !openAiOn(c) ? json(404, { error: "not_found" }) : get ? json(200, prMetadata(c, "openai"), pub) : json(405, { error: "method_not_allowed" });
      case "/mcp":
        return mcp(c, o.surface ?? "full");
      case "/mcp/openai":
        return openAiOn(c) ? mcp(c, "openai") : json(404, { error: "not_found" });
      case "/oauth/register": {
        const res = await register(c);
        res.headers.set("access-control-allow-origin", "*");
        return res;
      }
      case "/oauth/authorize":
        return get ? authorizeStart(c) : json(405, { error: "method_not_allowed" });
      case "/oauth/finish-signup":
        return get ? authorizeFinishSignup(c) : json(405, { error: "method_not_allowed" });
      case "/oauth/retry":
        return get ? authorizeRetry(c) : json(405, { error: "method_not_allowed" });
      case "/oauth/cloud-return":
        return get?authorizeCloudReturn(c):json(405,{error:"method_not_allowed"});
      case "/oauth/authorize/phone":
        return authorizeStep(c, "phone");
      case "/oauth/authorize/code":
        return authorizeStep(c, "code");
      case "/oauth/authorize/resend":
        return authorizeStep(c, "resend");
      case "/oauth/authorize/change-phone":
        return authorizeStep(c, "change_phone");
      case "/oauth/authorize/signup":
        return authorizeSignup(c);
      case "/oauth/authorize/consent":
        return authorizeStep(c, "consent");
      case "/oauth/authorize/cancel":
        return authorizeStep(c, "cancel");
      case "/oauth/token": {
        const res = await token(c);
        res.headers.set("access-control-allow-origin", "*");
        return res;
      }
      case "/oauth/revoke": {
        const res = await revoke(c);
        res.headers.set("access-control-allow-origin", "*");
        return res;
      }
      case "/oauth/consents":
        return consents(c, false);
      case "/oauth/consents/revoke":
        return consents(c, true);
    }
    return json(404, { error: "not_found" });
  }

  return {
    store,
    async assistantUpdateSurfaces(personId, app) {
      const surfaces = new Set<AssistantKind>();
      const owners = new Map<string, boolean | undefined>();
      for (const { grant, client } of await store.assistantGrants(personId, now(), app)) {
        const assistant = localUpdateSurface(grant, client, now());
        if (!assistant || surfaces.has(assistant)) continue;
        if (!owners.has(grant.phoneKey)) owners.set(grant.phoneKey, await assistantGrantOwnerCurrent(grant));
        if (grant.expiresAt > now() && owners.get(grant.phoneKey)) surfaces.add(assistant);
      }
      return [...surfaces];
    },
    assistantUpdateSurfacesForClaim(candidates) {
      const surfaces = new Set<AssistantKind>();
      const at = now();
      for (const { grant, client } of candidates) {
        const assistant = localUpdateSurface(grant, client, at);
        if (assistant) surfaces.add(assistant);
      }
      return [...surfaces];
    },
    async revokeAllFor(e164, app, ro = {}) {
      const at = now();
      const key = o.platform.phoneKey(e164);
      let n = 0;
      for (const id of app ? [app] : (Object.keys(apps) as McpAppId[])) {
        for (const g of await store.grantsFor(key, id, at)) {
          if (await revokeGrant(g.id, at)) {
            n++;
            await store.audit({ at, kind: "consent_revoked", clientId: g.clientId, grantId: g.id, app: id, detail: "account change" });
          }
        }
      }
      if (ro.forget) await store.forgetPhone(key, e164, app);
      return n;
    },
    async discardSignupDrafts(phoneKeys) {
      for (const key of new Set(phoneKeys)) {
        for (const id of (Object.keys(apps) as McpAppId[]).filter(signupDraftAppEnabled)) await store.deleteSignupDrafts(key, id);
      }
    },
    async discardAgeRefusedSignupDrafts(phoneKey) {
      for (const id of (Object.keys(apps) as McpAppId[]).filter(signupDraftAppEnabled)) {
        if (signupDraftAfterAgeRecorded(await o.platform.signupAgeAllowed(phoneKey, id, now())) === "DeleteDraft") await store.deleteSignupDrafts(phoneKey, id);
      }
    },
    async forgetPerson(personId, app) {
      const removed = await store.forgetPerson(personId, app);
      const at = now();
      let revoked = 0;
      for (const grant of removed) {
        await reconcileAssistantSignal(grant);
        if (grant.revokedAt === null && grant.expiresAt > at) {
          revoked++;
          await store.audit({ at, kind: "consent_revoked", clientId: grant.clientId, grantId: grant.id, app: grant.app, detail: "account change" });
        }
      }
      return revoked;
    },
    sweep,
    async fetch(req, server) {
      const url = new URL(req.url);
      if (!OWNED(url.pathname)) return undefined;
      try {
        await sweep();
        let peer: string | undefined;
        try { peer = server?.requestIP(req)?.address; } catch { /* not a served request (tests) */ }
        return await handle(req, url, peer);
      } catch (e) {
        log(`[mcp] ${req.method} ${url.pathname} failed: ${(e as Error).message}`);
        return json(500, { error: "server_error" });
      }
    },
  };
}
