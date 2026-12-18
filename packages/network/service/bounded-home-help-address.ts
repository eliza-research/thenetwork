import { homeHelpAddressStep, type HomeHelpAddressStep } from "../../core/src/generated/privateHomeHelpVenue.ts";
import type { SQL } from "../../core/src/runtime/postgres.ts";
import { isAppId } from "../../platform/src/apps.ts";
import type { BoundedHomeHelpConsent, HomeHelpConsentKey } from "../src/bounded-home-help-consent.ts";
import { homeHelpPlanCode } from "./bounded-home-help-consent-command.ts";

const UUID_PATTERN = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;
const CONTROL_OR_SURROGATE = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u;
const MAX_REVISION = 2_147_483_647;
const MAX_TIMESTAMP_MS = 253_402_300_799_999;

function canonicalUuid(value: unknown): string | undefined {
  if (typeof value !== "string" || CONTROL_OR_SURROGATE.test(value)) return;
  const normalized = value.trim().toLowerCase();
  return UUID_PATTERN.test(normalized) ? normalized : undefined;
}

function validRevision(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0 && value <= MAX_REVISION;
}

function validTimestamp(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= MAX_TIMESTAMP_MS;
}

function validMemberId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.trim() === value && !CONTROL_OR_SURROGATE.test(value);
}

function canonicalKey(key: HomeHelpConsentKey): HomeHelpConsentKey | undefined {
  if (!isAppId(key.app) || !validRevision(key.revision)) return;
  const id = canonicalUuid(key.id);
  return id ? { app: key.app, id, revision: key.revision } : undefined;
}

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

function canonicalOrigin(origin: string): string | undefined {
  if (typeof origin !== "string" || CONTROL_OR_SURROGATE.test(origin)) return;
  const trimmed = origin.trim().replace(/\/+$/u, "");
  if (!trimmed) return;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return;
  }
  if (
    (parsed.protocol !== "https:" && parsed.protocol !== "http:") ||
    (parsed.protocol === "http:" && !LOOPBACK_HOSTS.has(parsed.hostname)) ||
    !parsed.hostname ||
    parsed.hostname.endsWith(".") ||
    parsed.username ||
    parsed.password ||
    parsed.pathname !== "/" ||
    parsed.search ||
    parsed.hash
  ) {
    return;
  }
  return parsed.origin;
}

function homeHelpAddressPage(origin: string, key: { id: string; revision: number }): string {
  return `${origin}/home-help#${homeHelpPlanCode(key.id)}-${key.revision}`;
}

const CLOSED = "The private address step for that home-help plan is not open. It opens only when everyone on the current plan agrees.";

function text(step: HomeHelpAddressStep, link: string): string {
  switch (step) {
    case "RequesterAddsAddress": return `Everyone on this plan agreed. Add the street address only on this private page, after you confirm your phone there: ${link}\nDo not send the address in this conversation.`;
    case "RequesterAddressSaved": return `Your address is saved for this plan. Only the people who agreed can read it on the private page. To remove it, use the same page: ${link}`;
    case "HelperReadsAddress": return `The address for this plan is on a private page. Confirm your phone there to read it: ${link}`;
    case "AddressStepClosed": return CLOSED;
    default: { const _exhaustive: never = step; return _exhaustive; }
  }
}

async function resolveHomeHelpAddressStep(
  tx: SQL,
  consent: Pick<BoundedHomeHelpConsent, "currentConsent">,
  key: HomeHelpConsentKey,
  memberId: string,
  now: number,
): Promise<{ step: HomeHelpAddressStep; version?: { id: string; revision: number } }> {
  const normalizedKey = canonicalKey(key);
  if (!normalizedKey || !validMemberId(memberId) || !validTimestamp(now)) return { step: "AddressStepClosed" };
  const plan = await consent.currentConsent(tx, normalizedKey);
  const planId = plan ? canonicalUuid(plan.id) : undefined;
  if (
    !plan ||
    plan.app !== normalizedKey.app ||
    planId !== normalizedKey.id ||
    plan.revision !== normalizedKey.revision ||
    plan.phase !== "Approved" ||
    !plan.approval ||
    !validMemberId(plan.requesterId) ||
    !Array.isArray(plan.helperIds) ||
    !validTimestamp(plan.draft?.expiresAt)
  ) {
    return { step: "AddressStepClosed" };
  }
  const [row] = await tx<{ revision: number; expires_at: Date; sealed: boolean }[]>`select revision, expires_at, ciphertext is not null as sealed
    from network.bounded_home_help_venue where app_id=${plan.app} and plan_id=${planId}`;
  const rowExpiresAt = row?.expires_at instanceof Date ? row.expires_at.getTime() : Number.NaN;
  const stored =
    !!row &&
    row.sealed === true &&
    Number.isSafeInteger(row.revision) &&
    row.revision === plan.revision &&
    Number.isFinite(rowExpiresAt) &&
    rowExpiresAt === plan.draft.expiresAt;
  const step = homeHelpAddressStep(
    plan.requesterId === memberId,
    plan.helperIds.includes(memberId),
    true,
    stored,
    !!row && !stored,
    now,
    plan.draft.expiresAt,
  );
  return { step, version: { id: planId, revision: plan.revision } };
}

export async function homeHelpAddressStepOf(tx: SQL, consent: Pick<BoundedHomeHelpConsent, "currentConsent">, key: HomeHelpConsentKey,
  memberId: string, now: number): Promise<HomeHelpAddressStep> {
  return (await resolveHomeHelpAddressStep(tx, consent, key, memberId, now)).step;
}

type HomeHelpAddressStatus = { role: "requester" | "helper"; addressSaved: boolean };

export function homeHelpAddressStatus(step: HomeHelpAddressStep): HomeHelpAddressStatus | undefined {
  switch (step) {
    case "RequesterAddsAddress": return { role: "requester", addressSaved: false };
    case "RequesterAddressSaved": return { role: "requester", addressSaved: true };
    case "HelperReadsAddress": return { role: "helper", addressSaved: true };
    case "AddressStepClosed": return undefined;
    default: { const _exhaustive: never = step; return _exhaustive; }
  }
}

export async function homeHelpAddressReply(tx: SQL, consent: Pick<BoundedHomeHelpConsent, "currentConsent">, key: HomeHelpConsentKey,
  memberId: string, origin: string, now: number): Promise<{ body: string; link?: string }> {
  const { step, version } = await resolveHomeHelpAddressStep(tx, consent, key, memberId, now);
  const cleanOrigin = canonicalOrigin(origin);
  if (step === "AddressStepClosed" || !version || !cleanOrigin) return { body: CLOSED };
  const link = homeHelpAddressPage(cleanOrigin, version);
  return { body: text(step, link), link };
}
