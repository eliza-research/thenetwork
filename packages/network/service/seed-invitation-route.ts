import { seedInvitationBatchSizeAllowed, seedInvitationCitySupported, seedInvitationVouchSizeAllowed } from "../../core/src/generated/seedInvitation.ts";
import type { SQL } from "../../core/src/runtime/postgres.ts";
import { allowed, rolesFor } from "../../../apps/observatory/src/staff.ts";
import { STAFF_ROLES, type RoleGrant, type StaffRole, type StaffUser } from "../../../apps/observatory/src/types.ts";
import { isAppId, type AppId } from "../../platform/src/apps.ts";
import { normalizePhone } from "../../platform/src/phone.ts";

type SeedCity = "nyc" | "sf";

interface SeedInvitationEntry {
  e164: string;
  homeCity: SeedCity;
  vouchNote: string;
}

interface SeedInvitationBatch {
  requestId: string;
  entries: SeedInvitationEntry[];
}

const BATCH_ID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const SEED_BATCH_ID = /^sib_[0-9a-f]{64}$/;
const CONTROL_CHAR = /[\u0000-\u001f\u007f]/u;
const UNSAFE_VOUCH = /[\u0000-\u001f\u007f\p{Cs}]/u;
const MAX_EPOCH_MS = 8_640_000_000_000_000;

const validEpochMs = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= MAX_EPOCH_MS;

const validStaffId = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= 320 && value === value.trim() && !CONTROL_CHAR.test(value);

const isStaffRole = (value: unknown): value is StaffRole =>
  typeof value === "string" && (STAFF_ROLES as readonly string[]).includes(value);

function readExactPlainObject(input: unknown, expectedKeys: readonly string[]): Record<string, unknown> | undefined {
  try {
    if (!input || typeof input !== "object" || Array.isArray(input)) return;
    const proto = Object.getPrototypeOf(input);
    if (proto !== Object.prototype && proto !== null) return;
    const ownKeys = Reflect.ownKeys(input);
    if (ownKeys.length !== expectedKeys.length) return;
    const out: Record<string, unknown> = Object.create(null);
    for (const key of ownKeys) {
      if (typeof key === "symbol" || key === "__proto__" || !expectedKeys.includes(key)) return;
      const descriptor = Object.getOwnPropertyDescriptor(input, key);
      if (!descriptor || !descriptor.enumerable || !Object.hasOwn(descriptor, "value")) return;
      out[key] = descriptor.value;
    }
    return out;
  } catch {
    return;
  }
}

function readPlainArray(input: unknown): unknown[] | undefined {
  try {
    if (!Array.isArray(input) || Object.getPrototypeOf(input) !== Array.prototype) return;
    const len = input.length;
    if (!seedInvitationBatchSizeAllowed(len)) return;
    const ownKeys = Reflect.ownKeys(input);
    if (ownKeys.length !== len + 1) return;
    const out: unknown[] = [];
    for (let i = 0; i < len; i += 1) {
      const descriptor = Object.getOwnPropertyDescriptor(input, String(i));
      if (!descriptor || !descriptor.enumerable || !Object.hasOwn(descriptor, "value")) return;
      out.push(descriptor.value);
    }
    return out;
  } catch {
    return;
  }
}

function snapshotStaffUser(rawUser: unknown): StaffUser | undefined {
  try {
    if (!rawUser || typeof rawUser !== "object" || Array.isArray(rawUser)) return;
    const candidate = rawUser as StaffUser;
    const id = candidate.id;
    const rawRoles = candidate.roles;
    const rawGrants = candidate.grants;
    const via = candidate.via;
    if (!validStaffId(id) || (via !== "token" && via !== "sso") || !Array.isArray(rawRoles)) return;
    const roles: StaffRole[] = [];
    for (let i = 0; i < rawRoles.length; i += 1) {
      const role = rawRoles[i];
      if (!isStaffRole(role)) return;
      if (!roles.includes(role)) roles.push(role);
    }
    let grants: RoleGrant[];
    if (rawGrants === undefined) {
      grants = roles.map(role => ({ role, app: "*" }));
    } else {
      if (!Array.isArray(rawGrants)) return;
      grants = [];
      for (let i = 0; i < rawGrants.length; i += 1) {
        const grant = rawGrants[i];
        if (!grant || typeof grant !== "object" || Array.isArray(grant)) return;
        const role = grant.role;
        const grantApp = grant.app;
        if (!isStaffRole(role) || typeof grantApp !== "string" || (grantApp !== "*" && !isAppId(grantApp))) return;
        grants.push({ role, app: grantApp });
      }
    }
    return { id, roles, grants, via };
  } catch {
    return;
  }
}

function seedCity(value: unknown): value is SeedCity {
  return typeof value === "string" && seedInvitationCitySupported(value);
}

export function seedInvitationBatch(input: unknown): SeedInvitationBatch | undefined {
  const root = readExactPlainObject(input, ["batchId", "invitations"]);
  if (!root) return;
  const batchId = root.batchId;
  if (typeof batchId !== "string" || !BATCH_ID.test(batchId)) return;
  const invitations = readPlainArray(root.invitations);
  if (!invitations) return;
  const recipients = new Set<string>();
  const entries: SeedInvitationEntry[] = [];
  for (const rawEntry of invitations) {
    const entry = readExactPlainObject(rawEntry, ["phone", "city", "vouch"]);
    if (!entry) return;
    const city = entry.city;
    const rawVouch = entry.vouch;
    if (!seedCity(city) || typeof rawVouch !== "string" || UNSAFE_VOUCH.test(rawVouch)) return;
    const e164 = normalizePhone(entry.phone);
    const vouchNote = rawVouch.trim();
    if (!e164 || recipients.has(e164) || !seedInvitationVouchSizeAllowed(Buffer.byteLength(vouchNote, "utf8"))) return;
    recipients.add(e164);
    entries.push({ e164, homeCity: city, vouchNote });
  }
  return { requestId: batchId, entries };
}

/** Persist attribution to the authenticated issuer without recipient details in the staff log. */
export async function auditSeedInvitationBatch(tx: SQL, app: AppId, user: StaffUser, batchId: string, count: number, at: number): Promise<void> {
  const actor = snapshotStaffUser(user);
  if (!isAppId(app) || !actor || !allowed(actor, ["admin"], app, "real") || typeof batchId !== "string" || !SEED_BATCH_ID.test(batchId)) {
    throw new TypeError("Invalid seed invitation batch audit entry");
  }
  if (typeof count !== "number" || !Number.isSafeInteger(count) || !seedInvitationBatchSizeAllowed(count)) {
    throw new RangeError("Invalid seed invitation batch count");
  }
  if (!validEpochMs(at)) {
    throw new RangeError("Invalid seed invitation batch audit timestamp");
  }
  const roles = [...rolesFor(actor, app, "real")];
  await tx`insert into network.staff_audit (at, actor, roles, action, target_type, target_id, mode, ok, detail, app_id)
    values (${new Date(at)}, ${actor.id}, ${tx.array(roles, "TEXT")}, 'issue_seed_invitation_batch', 'case', ${batchId}, 'real', true,
      ${{ count }}::jsonb, ${app})`;
}
