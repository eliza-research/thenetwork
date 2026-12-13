import type { SQL } from "../../core/src/runtime/postgres.ts";
import { resolveConsent, type ConsentEvent, type ConsentState } from "../../platform/src/consent.ts";
import { isAppId, type AppId } from "../../platform/src/apps.ts";
import { normalizePhone } from "../../platform/src/phone.ts";

const CONTROL_CHAR = /[\u0000-\u001f\u007f]/u;
const LONE_SURROGATE = /(?:[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF])/;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const E164_PATTERN = /^\+[1-9]\d{6,14}$/u;

function canonicalPhone(raw: unknown): string | undefined {
  if (typeof raw !== "string" || raw.length === 0 || CONTROL_CHAR.test(raw) || LONE_SURROGATE.test(raw)) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  return normalizePhone(trimmed) ?? (E164_PATTERN.test(trimmed) ? trimmed : undefined);
}

function canonicalUuid(raw: unknown): string | undefined {
  if (typeof raw !== "string" || !UUID_PATTERN.test(raw)) return undefined;
  return raw.toLowerCase();
}

export async function ledgerOptedOut(tx: SQL, e164: string, app: AppId): Promise<boolean> {
  if (!isAppId(app)) return true;
  const phone = canonicalPhone(e164);
  if (!phone) return true;
  const events = await tx<{ app_id: AppId | null; state: ConsentState; at: Date }[]>`select distinct on (app_id) app_id,state,at from platform.consent_events
    where e164=${phone} and (app_id=${app} or app_id is null) order by app_id,at desc,id desc`;
  let appEvent: ConsentEvent | undefined;
  let globalEvent: ConsentEvent | undefined;
  for (const row of events) {
    if (row.state !== "opted_in" && row.state !== "opted_out") return true;
    const at = new Date(row.at).getTime();
    if (!Number.isSafeInteger(at)) return true;
    const parsed: ConsentEvent = { e164: phone, app: row.app_id, source: "canonical-ledger", state: row.state, at };
    if (row.app_id === app) appEvent = parsed;
    else if (row.app_id === null) globalEvent = parsed;
  }
  return resolveConsent({ app: appEvent, global: globalEvent }) === "opted_out";
}

export async function personLedgerOptedOut(tx: SQL, personId: string, app: AppId): Promise<boolean> {
  if (!isAppId(app)) return true;
  const normalizedPersonId = canonicalUuid(personId);
  if (!normalizedPersonId) return true;
  const [person] = await tx<{ active: boolean; suppressed_or_held: boolean }[]>`select
      p.deleted_at is null as active,
      (
        (p.phone_hash is not null and exists(select 1 from platform.suppression s where s.phone_hash=p.phone_hash))
        or exists(select 1 from platform.phone_identities ph where ph.person_id=p.id and ph.hold is not null)
      ) as suppressed_or_held
    from platform.people p
    where p.id=${normalizedPersonId}::uuid`;
  if (!person || !person.active || person.suppressed_or_held) return true;
  const phones = await tx<{ e164: string }[]>`select e164 from platform.phone_identities where person_id=${normalizedPersonId}::uuid order by e164`;
  for (const phone of phones) if (await ledgerOptedOut(tx, phone.e164, app)) return true;
  return false;
}
