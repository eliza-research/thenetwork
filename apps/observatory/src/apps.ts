import {
  APP_TO_DOMAIN, DOMAIN_IDS, DOMAIN_LABELS, DOMAIN_TO_APP, isCareerDomain, isLoveDomain, isDomainId, isFriendshipDomain, toDomainId,
  type DomainId,
} from "@thenetwork/core";
import { APP_IDS, APPS, DEFAULT_SLA_HOURS, isAppId, type AppId } from "@thenetwork/platform/apps";
import { REVIEW_REASONS, type ReviewReason } from "./types.ts";

export {
  APP_IDS, APP_TO_DOMAIN, APPS, DOMAIN_IDS, DOMAIN_LABELS, DOMAIN_TO_APP, isAppId, isCareerDomain, isLoveDomain,
  isDomainId, isFriendshipDomain, toDomainId, type AppId, type DomainId,
};

export function inferDomain(input: { app?: string; category?: string; generator?: string; workIntroChannel?: unknown }): DomainId {
  // App, category and generator arrive as stored text: a padded or capitalized
  // spelling (" Love ", "Romance", " career_x") names the same domain as the
  // canonical lowercase one, not friendship by default.
  const app = input.app?.trim().toLowerCase();
  const category = input.category?.trim().toLowerCase();
  const generator = (input.generator ?? "").trim();
  if (app === "love" || category === "romance" || /^love_/i.test(generator)) return "love";
  if (app === "career" || category === "professional" || input.workIntroChannel !== undefined || /^(?:career_|work_)/i.test(generator)) return "career";
  return "friendship";
}

export { domainAppsFor, DEFAULT_SLA_HOURS } from "@thenetwork/platform/apps";

/** A role grant's app: one app, or every app ("*"). */
export type AppScope = AppId | "*";
/** The app a request without `app` belongs to (the console before the four apps). */
export const DEFAULT_APP: AppId = "ntwrk";

/**
 * One review reason code. `base` is the PRD 32.8 code the Network stores (its decide() and the
 * review_items check accept only those). An app code that differs from its base goes to the Network
 * as the base code with "[code]" at the start of the note, so the training label keeps it.
 */
export interface AppReason { code: string; label: string; base: ReviewReason }

const PRD: Record<ReviewReason, string> = {
  weak_reason: "Weak reason", privacy_risk: "Privacy risk", capacity_concern: "Capacity concern", wrong_timing: "Wrong timing",
  safety: "Safety", tone: "Tone", duplicate: "Duplicate", other: "Other",
};
const prd = (code: ReviewReason): AppReason => ({ code, label: PRD[code], base: code });

/** Reason codes per app, in key order (1-8 in the review queue). ntwrk and friendship keep the PRD 32.8 list. */
export const APP_REASONS: Record<AppId, AppReason[]> = Object.fromEntries(APP_IDS.map(a => [a, REVIEW_REASONS.map(prd)])) as Record<AppId, AppReason[]>;
APP_REASONS.love = [
  prd("weak_reason"), { code: "preference_mismatch", label: "Preference mismatch", base: "weak_reason" },
  { code: "safety_concern", label: "Safety concern", base: "safety" }, prd("privacy_risk"), prd("wrong_timing"), prd("tone"), prd("duplicate"), prd("other"),
];
APP_REASONS.career = [
  prd("weak_reason"), { code: "not_qualified", label: "Not qualified", base: "weak_reason" },
  { code: "role_closed", label: "Role closed", base: "wrong_timing" }, prd("privacy_risk"), prd("capacity_concern"), prd("tone"), prd("duplicate"), prd("other"),
];

export const appReason = (app: AppId, code: string | undefined) => (code ? APP_REASONS[app].find(r => r.code === code) : undefined);

/**
 * A reviewer's reason as the Network takes it: the app's code -> its PRD 32.8 base code, with
 * "[code]" in front of the note when they differ. undefined: not one of this app's codes.
 */
export function toNetworkReason(app: AppId, code: string, note?: string): { reason: ReviewReason; note?: string } | undefined {
  const r = appReason(app, code);
  if (!r) return undefined;
  const n = note?.trim();
  return r.code === r.base ? { reason: r.base, ...(n ? { note: n } : {}) } : { reason: r.base, note: `[${r.code}]${n ? ` ${n}` : ""}` };
}

/**
 * Review SLA per app in hours: how long an item may wait before the console counts an SLA miss (the
 * Network's own deadline still expires items unsent). Defaults are founder decisions: love 6 h (a
 * love introduction goes stale fast), career 24 h (hiring reviewers check a role), the others 12 h.
 * OBSERVATORY_REVIEW_SLA_HOURS="love:6,career:24" overrides them.
 */
export function slaHours(spec = process.env.OBSERVATORY_REVIEW_SLA_HOURS): Record<AppId, number> {
  const out = { ...DEFAULT_SLA_HOURS };
  for (const part of (spec ?? "").split(",").map(x => x.trim()).filter(Boolean)) {
    const [a, h] = part.split(":");
    const n = Number(h);
    if (!isAppId(a) || !Number.isFinite(n) || n <= 0) throw new Error(`OBSERVATORY_REVIEW_SLA_HOURS: bad entry "${part}" (use app:hours)`);
    out[a] = n;
  }
  return out;
}

/**
 * Apps whose membership is private to the app (PRD 40.3 "Cross-app privacy": love membership and
 * love data are never visible to the other apps or their default admin views). The cross-app person
 * view leaves them out of its summary; they show only in their own app's views, or after a typed
 * reason opens their panel (audited).
 */
export const PRIVATE_APPS: ReadonlySet<string> = new Set(["love"]);
export const isPrivateApp = (app: string) => PRIVATE_APPS.has(app);

/** The app's short banner name: "LOVE", "NTWRK". */
export const appBanner = (app: AppId) => app.toUpperCase();

/** Public facts the console shows about an app (the switcher, the banner, the review queue). */
export interface ConsoleApp {
  id: AppId; name: string; domain: string; minJoinAge: number; minMatchAge: number;
  reasons: AppReason[]; slaHours: number;
}
export function consoleApps(sla = slaHours()): ConsoleApp[] {
  return APP_IDS.map(a => ({
    id: a, name: APPS[a].name, domain: APPS[a].domain, minJoinAge: APPS[a].minJoinAge, minMatchAge: APPS[a].minMatchAge,
    reasons: APP_REASONS[a], slaHours: sla[a],
  }));
}

/** "OBSERVATORY_DATABASE_URL_LOVE": the app's read login (a member of network_observatory_<app>). */
export const appUrlEnv = (app: AppId) => `OBSERVATORY_DATABASE_URL_${app.toUpperCase()}`;
