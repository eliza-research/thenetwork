import type { LandingLinks } from "@thenetwork/ui/site";

export type SiteTelemetryEvent =
  | "site_visit"
  | "cta_triggered"
  | "signup_started"
  | "signup_verified"
  | "link_click"
  | "qr_scan"
  | "agent_handoff"
  | "cta_copy_prompt"
  | "cta_open_sms"
  | "cta_open_join"
  | "oauth_start"
  | "join_underage_declined";

export interface SiteAttribution {
  readonly utmSource?: string;
  readonly utmMedium?: string;
  readonly utmCampaign?: string;
  readonly utmContent?: string;
  readonly utmTerm?: string;
  readonly qrBatch?: string;
  readonly ref?: string;
  readonly landingPath?: string;
  readonly referrerHost?: string;
}

const STORAGE_KEY = "tn_attr_v1";
const COOKIE_KEY = "tn_attr";
const MAX_FIELD_LEN = 128;
const SAFE_TAG_TOKEN_RE = /^[A-Za-z0-9._:/-]{1,64}$/;
const EMAIL_LIKE_RE = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i;
const DIGIT_RUN_RE = /\+?\d[\d\s().-]{7,}\d/g;
const DATE_RUN_RE = /^(?:19|20)\d{2}([-.])(?:0[1-9]|1[0-2])\1(?:0[1-9]|[12]\d|3[01])(?:-\d)?$/;

function piiLike(value: string): boolean {
  return EMAIL_LIKE_RE.test(value) || (value.match(DIGIT_RUN_RE) ?? []).some(run => !DATE_RUN_RE.test(run) && run.replace(/\D/g, "").length >= 10);
}

function cleanParam(value: string | null | undefined): string | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_FIELD_LEN || /[\r\n\0]/.test(trimmed) || piiLike(trimmed)) return undefined;
  return trimmed;
}

function parseAttributionObject(raw: unknown): SiteAttribution | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  const pick = (k: keyof SiteAttribution) =>
    typeof record[k] === "string" ? cleanParam(record[k]) : undefined;
  const qrBatch = pick("qrBatch") ?? (typeof record.qrCode === "string" ? cleanParam(record.qrCode) : undefined);
  const result: SiteAttribution = {
    ...(pick("utmSource") ? { utmSource: pick("utmSource") } : {}),
    ...(pick("utmMedium") ? { utmMedium: pick("utmMedium") } : {}),
    ...(pick("utmCampaign") ? { utmCampaign: pick("utmCampaign") } : {}),
    ...(pick("utmContent") ? { utmContent: pick("utmContent") } : {}),
    ...(pick("utmTerm") ? { utmTerm: pick("utmTerm") } : {}),
    ...(qrBatch ? { qrBatch } : {}),
    ...(pick("ref") ? { ref: pick("ref") } : {}),
    ...(pick("landingPath") ? { landingPath: pick("landingPath") } : {}),
    ...(pick("referrerHost") ? { referrerHost: pick("referrerHost") } : {}),
  };
  return Object.keys(result).length > 0 ? result : undefined;
}

function readCookieAttribution(): SiteAttribution | undefined {
  if (typeof document === "undefined" || !document.cookie) return undefined;
  for (const part of document.cookie.split(";")) {
    const idx = part.indexOf("=");
    if (idx < 0) continue;
    if (part.slice(0, idx).trim() !== COOKIE_KEY) continue;
    const raw = part.slice(idx + 1).trim();
    if (!raw || raw.length > 1536) return undefined;
    try {
      return parseAttributionObject(JSON.parse(decodeURIComponent(raw)));
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function writeCookieAttribution(attr: SiteAttribution): void {
  if (typeof document === "undefined") return;
  try {
    const encoded = encodeURIComponent(JSON.stringify(attr));
    if (encoded.length > 1024) return;
    const secure = typeof window !== "undefined" && window.location.protocol === "https:" ? "; Secure" : "";
    document.cookie = `${COOKIE_KEY}=${encoded}; Path=/; SameSite=Lax; Max-Age=86400${secure}`;
  } catch {
    return;
  }
}

function clearCookieAttribution(): void {
  if (typeof document === "undefined") return;
  try {
    const secure = typeof window !== "undefined" && window.location.protocol === "https:" ? "; Secure" : "";
    document.cookie = `${COOKIE_KEY}=; Path=/; SameSite=Lax; Max-Age=0${secure}`;
  } catch {
    return;
  }
}

function safeReferrerHost(): string | undefined {
  if (typeof document === "undefined" || !document.referrer) return undefined;
  try {
    const refUrl = new URL(document.referrer);
    if (typeof window !== "undefined" && refUrl.hostname === window.location.hostname) {
      return undefined;
    }
    return cleanParam(refUrl.hostname);
  } catch {
    return undefined;
  }
}

export function readStoredAttribution(): SiteAttribution | undefined {
  if (typeof window === "undefined") return undefined;
  try {
    const raw = window.sessionStorage.getItem(STORAGE_KEY);
    if (raw) {
      const parsed = parseAttributionObject(JSON.parse(raw));
      if (parsed) return parsed;
    }
  } catch {
    // Fall back to first-party cookie when sessionStorage is unavailable.
  }
  return readCookieAttribution();
}

export function clearStoredAttribution(): void {
  if (typeof window === "undefined") return;
  clearCookieAttribution();
  try {
    window.sessionStorage.removeItem(STORAGE_KEY);
  } catch {
    return;
  }
}

export function readAttributionFromLocation(): SiteAttribution | undefined {
  if (typeof window === "undefined") return undefined;
  const params = new URLSearchParams(window.location.search);
  const existing = readStoredAttribution() ?? {};
  const utmSource = cleanParam(params.get("utm_source")) ?? existing.utmSource;
  const utmMedium = cleanParam(params.get("utm_medium")) ?? existing.utmMedium;
  const utmCampaign = cleanParam(params.get("utm_campaign")) ?? existing.utmCampaign;
  const utmContent = cleanParam(params.get("utm_content")) ?? existing.utmContent;
  const utmTerm = cleanParam(params.get("utm_term")) ?? existing.utmTerm;
  const qrBatch = cleanParam(params.get("qr") ?? params.get("qr_batch")) ?? existing.qrBatch;
  const ref = cleanParam(params.get("ref")) ?? existing.ref;
  const landingPath = existing.landingPath ?? cleanParam(window.location.pathname);
  const referrerHost = existing.referrerHost ?? safeReferrerHost();

  const merged: SiteAttribution = {
    ...(utmSource ? { utmSource } : {}),
    ...(utmMedium ? { utmMedium } : {}),
    ...(utmCampaign ? { utmCampaign } : {}),
    ...(utmContent ? { utmContent } : {}),
    ...(utmTerm ? { utmTerm } : {}),
    ...(qrBatch ? { qrBatch } : {}),
    ...(ref ? { ref } : {}),
    ...(landingPath ? { landingPath } : {}),
    ...(referrerHost ? { referrerHost } : {}),
  };

  return Object.keys(merged).length > 0 ? merged : undefined;
}

export function captureAttributionFromLocation(): SiteAttribution | undefined {
  const merged = readAttributionFromLocation();
  if (!merged) return undefined;
  writeCookieAttribution(merged);
  try {
    window.sessionStorage.setItem(STORAGE_KEY, JSON.stringify(merged));
  } catch {
    return merged;
  }
  return merged;
}

function safeTagToken(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  return SAFE_TAG_TOKEN_RE.test(trimmed) && !piiLike(trimmed) ? trimmed : undefined;
}

/**
 * Produces a compact non-PII referral/campaign tag matching `@thenetwork/platform/attribution-tag`.
 */
export function encodeLandingRefTag(attr: SiteAttribution | undefined): string | undefined {
  if (!attr) return undefined;
  const qr = safeTagToken(attr.qrBatch);
  const ref = safeTagToken(attr.ref);
  const camp = safeTagToken(attr.utmCampaign);
  const src = safeTagToken(attr.utmSource);
  const med = safeTagToken(attr.utmMedium);
  const content = safeTagToken(attr.utmContent);

  if (qr && !ref && !camp && !src && !med && !content) return qr;
  if (ref && !qr && !camp && !src && !med && !content) return ref;

  const parts: string[] = [];
  if (qr) parts.push(`q=${qr}`);
  if (ref) parts.push(`r=${ref}`);
  if (camp) parts.push(`c=${camp}`);
  if (src) parts.push(`s=${src}`);
  if (med) parts.push(`m=${med}`);
  if (content) parts.push(`v=${content}`);
  if (parts.length === 0) return undefined;

  let encoded = "";
  for (const part of parts) {
    const next = encoded ? `${encoded};${part}` : part;
    if (next.length > 96) break;
    encoded = next;
  }
  return encoded || undefined;
}

/**
 * Enriches landing SMS deep-link and agent prompt with a compact non-PII referral/campaign tag
 * only when attribution codes are present; returns `links` untouched otherwise.
 */
export function enrichLandingLinks(links: LandingLinks, attr: SiteAttribution | undefined): LandingLinks {
  const tag = encodeLandingRefTag(attr);
  if (!tag) return links;
  const joinMessage = `${links.joinMessage} [ref:${tag}]`;
  return {
    ...links,
    prompt: `${links.prompt} (ref: ${tag})`,
    joinMessage,
    messagesHref: links.messagesHref === "" ? "" : `sms:${links.textLine}?body=${encodeURIComponent(joinMessage)}`,
  };
}

export function sendSiteEvent(
  event: SiteTelemetryEvent,
  opts: { readonly path?: string; readonly cta?: string; readonly app?: string } = {},
): boolean {
  if (typeof window === "undefined") return false;
  const attr = readStoredAttribution();
  const path = cleanParam(opts.path ?? window.location.pathname);
  const payload: Record<string, string> = {
    event,
    ...(path ? { path } : {}),
    ...(opts.cta ? { cta: opts.cta } : {}),
    ...(opts.app ? { app: opts.app } : {}),
    ...(attr?.utmSource ? { utmSource: attr.utmSource } : {}),
    ...(attr?.utmMedium ? { utmMedium: attr.utmMedium } : {}),
    ...(attr?.utmCampaign ? { utmCampaign: attr.utmCampaign } : {}),
    ...(attr?.utmContent ? { utmContent: attr.utmContent } : {}),
    ...(attr?.utmTerm ? { utmTerm: attr.utmTerm } : {}),
    ...(attr?.qrBatch ? { qrBatch: attr.qrBatch } : {}),
    ...(attr?.ref ? { ref: attr.ref } : {}),
    ...(attr?.referrerHost ? { referrerHost: attr.referrerHost } : {}),
  };
  const body = JSON.stringify(payload);
  if (body.length > 2048) return false;
  try {
    if (typeof navigator !== "undefined" && typeof navigator.sendBeacon === "function") {
      const blob = new Blob([body], { type: "application/json" });
      if (navigator.sendBeacon("/_t", blob)) return true;
    }
    void fetch("/_t", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body,
      keepalive: true,
      credentials: "omit",
    }).catch(() => undefined);
    return true;
  } catch {
    return false;
  }
}

/**
 * Sends a terminal join event with the stored attribution still attached, then clears the
 * attribution. Clearing first (as the under-age branch once did) strips utm/ref from the
 * event, so the decline cannot be attributed to the campaign that brought the visitor.
 */
export function sendSiteEventAndClearAttribution(
  event: SiteTelemetryEvent,
  opts: { readonly path?: string; readonly cta?: string; readonly app?: string } = {},
): boolean {
  try {
    return sendSiteEvent(event, opts);
  } finally {
    clearStoredAttribution();
  }
}
