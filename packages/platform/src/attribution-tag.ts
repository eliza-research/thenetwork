import { parseAttribution, type SignupAttribution } from "./accounts.ts";

export const ATTRIBUTION_COOKIE_NAME = "tn_attr";

const SAFE_TOKEN_RE = /^[A-Za-z0-9._:/-]{1,64}$/;
const EMAIL_RE = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i;
const PHONE_DIGIT_RUN_RE = /\+?\d[\d\s().-]{7,}\d/g;
const DATE_RUN_RE = /^(?:19|20)\d{2}([-.])(?:0[1-9]|1[0-2])\1(?:0[1-9]|[12]\d|3[01])(?:-\d)?$/;

function isSafeTagToken(value: string | undefined): value is string {
  if (!value) return false;
  const trimmed = value.trim();
  if (!SAFE_TOKEN_RE.test(trimmed)) return false;
  if (EMAIL_RE.test(trimmed)) return false;
  const digitRuns = trimmed.match(PHONE_DIGIT_RUN_RE) ?? [];
  if (digitRuns.some(run => !DATE_RUN_RE.test(run) && run.replace(/\D/g, "").length >= 10)) return false;
  return true;
}

/**
 * Encodes non-PII referral/campaign attribution into a compact tag suitable for SMS join
 * deep links (`join slop [ref:...]`) and agent signup prompts (`(ref: ...)`).
 */
export function encodeCompactRefTag(attr: SignupAttribution | undefined): string | undefined {
  if (!attr) return undefined;
  const qr = isSafeTagToken(attr.qrCode ?? attr.qrBatch) ? (attr.qrCode ?? attr.qrBatch)!.trim() : undefined;
  const ref = isSafeTagToken(attr.ref) ? attr.ref.trim() : undefined;
  const camp = isSafeTagToken(attr.utmCampaign) ? attr.utmCampaign.trim() : undefined;
  const src = isSafeTagToken(attr.utmSource) ? attr.utmSource.trim() : undefined;
  const med = isSafeTagToken(attr.utmMedium) ? attr.utmMedium.trim() : undefined;
  const content = isSafeTagToken(attr.utmContent) ? attr.utmContent.trim() : undefined;
  const mc = isSafeTagToken(attr.mcCode) ? attr.mcCode.trim() : undefined;

  // Single short code: emit clean bare token (e.g. "nyc-qr-01") for maximum human readability.
  if (qr && !ref && !camp && !src && !med && !content && !mc) return qr;
  if (ref && !qr && !camp && !src && !med && !content && !mc) return ref;

  const parts: string[] = [];
  if (qr) parts.push(`q=${qr}`);
  if (ref) parts.push(`r=${ref}`);
  if (camp) parts.push(`c=${camp}`);
  if (src) parts.push(`s=${src}`);
  if (med) parts.push(`m=${med}`);
  if (content) parts.push(`v=${content}`);
  if (mc) parts.push(`k=${mc}`);
  if (parts.length === 0) return undefined;

  // Keep the SMS body compact and within 96 chars.
  let encoded = "";
  for (const part of parts) {
    const candidate = encoded ? `${encoded};${part}` : part;
    if (candidate.length > 96) break;
    encoded = candidate;
  }
  return encoded || undefined;
}

/**
 * Decodes a compact referral/campaign tag back into structured zero-PII SignupAttribution.
 */
export function decodeCompactRefTag(raw: string): SignupAttribution | undefined {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 120) return undefined;

  if (!trimmed.includes("=")) {
    if (!isSafeTagToken(trimmed)) return undefined;
    const isQr = /^(?:qr_|COAST-|EVT-|FLIER-|SLEEVE-)/i.test(trimmed);
    const parsed = parseAttribution(isQr ? { qrBatch: trimmed, qrCode: trimmed } : { ref: trimmed, qrCode: trimmed });
    return parsed === "invalid" ? undefined : parsed;
  }

  const draft: Record<string, string> = {};
  for (const segment of trimmed.split(/[;,&]/)) {
    const eq = segment.indexOf("=");
    if (eq <= 0) continue;
    const key = segment.slice(0, eq).trim().toLowerCase();
    const val = segment.slice(eq + 1).trim();
    if (!isSafeTagToken(val)) continue;
    switch (key) {
      case "q": case "qr": draft.qrCode = val; draft.qrBatch = val; break;
      case "r": case "ref": draft.ref = val; break;
      case "c": case "camp": case "utm_campaign": draft.utmCampaign = val; break;
      case "s": case "src": case "utm_source": draft.utmSource = val; break;
      case "m": case "med": case "utm_medium": draft.utmMedium = val; break;
      case "v": case "cut": case "utm_content": draft.utmContent = val; break;
      case "k": case "mc": draft.mcCode = val; break;
      default: break;
    }
  }
  const parsed = parseAttribution(draft);
  return parsed === "invalid" ? undefined : parsed;
}

const SMS_REF_TAG_RE = /(?:\s|^)(?:"(?:\[ref:[^\]]{1,120}\]|\(ref:\s*[^)]{1,120}\))[.!?,;:…]*"|\'(?:\[ref:[^\]]{1,120}\]|\(ref:\s*[^)]{1,120}\))[.!?,;:…]*\'|“(?:\[ref:[^\]]{1,120}\]|\(ref:\s*[^)]{1,120}\))[.!?,;:…]*”|‘(?:\[ref:[^\]]{1,120}\]|\(ref:\s*[^)]{1,120}\))[.!?,;:…]*’|(?:\[ref:[^\]]{1,120}\]|\(ref:\s*[^)]{1,120}\)))(?:[.!?,;:…]+["\'”’)\]]*(?=\s|$)|["\'”’)\]]+(?=\s|$))?(?=\s|$)/gi;

/**
 * Extracts and strips optional `[ref:...]` or `(ref: ...)` tags from SMS join messages
 * without perturbing keyword routing, name extraction, or age extraction.
 */
export function extractSmsAttribution(text: string): { cleanedText: string; attribution?: SignupAttribution } {
  let attribution: SignupAttribution | undefined;
  const cleanedText = text.replace(SMS_REF_TAG_RE, full => {
    const inner = /\[ref:([^\]]{1,120})\]|\(ref:\s*([^)]{1,120})\)/i.exec(full);
    const decoded = decodeCompactRefTag((inner?.[1] ?? inner?.[2] ?? "").trim());
    if (!decoded) return full;
    attribution = { ...attribution, ...decoded, entrySurface: "sms" };
    return " ";
  }).replace(/\s+/g, " ").trim();
  return attribution ? { cleanedText, attribution } : { cleanedText: text };
}

/**
 * Serializes non-PII attribution for the first-party `tn_attr` cookie shared between
 * landing pages, `/r/*` shortlinks, and `/oauth/*` MCP browser signups.
 */
export function encodeAttributionCookieValue(attr: SignupAttribution): string | undefined {
  const parsed = parseAttribution(attr);
  if (!parsed || parsed === "invalid") return undefined;
  const json = JSON.stringify(parsed);
  if (json.length > 768) return undefined;
  return encodeURIComponent(json);
}

/**
 * Reads and validates the `tn_attr` first-party cookie from a raw HTTP Cookie header.
 */
export function parseAttributionCookieHeader(cookieHeader: string | null | undefined): SignupAttribution | undefined {
  if (!cookieHeader) return undefined;
  for (const part of cookieHeader.split(";")) {
    const idx = part.indexOf("=");
    if (idx < 0) continue;
    const name = part.slice(0, idx).trim();
    if (name !== ATTRIBUTION_COOKIE_NAME) continue;
    const rawVal = part.slice(idx + 1).trim();
    if (!rawVal || rawVal.length > 1536) return undefined;
    try {
      const decoded = decodeURIComponent(rawVal);
      const parsed = parseAttribution(JSON.parse(decoded));
      return parsed === "invalid" ? undefined : parsed;
    } catch {
      return undefined;
    }
  }
  return undefined;
}
