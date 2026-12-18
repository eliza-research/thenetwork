import type { City, ParticipationState, Preferences } from "@thenetwork/core";
import type { SQL } from "../../core/src/runtime/postgres.ts";
import { isAppId, type AppInfo } from "../../platform/src/apps.ts";
import type { Accounts } from "../../platform/src/accounts.ts";
import { normalizePhone } from "../../platform/src/phone.ts";

const CONTROL_OR_SURROGATE = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u;
const UUID_PATTERN = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;

function validMemberId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.trim() === value && !CONTROL_OR_SURROGATE.test(value);
}

function canonicalUuid(value: unknown): string | undefined {
  if (typeof value !== "string" || value.trim() !== value || CONTROL_OR_SURROGATE.test(value)) return;
  const lower = value.toLowerCase();
  return UUID_PATTERN.test(lower) ? lower : undefined;
}

export interface MemberCommandOwner { app: AppInfo; memberId: string; e164: string }
interface MemberRow { home_city: City; home_area: string | null; prefs: Partial<Preferences>; participation_state: ParticipationState }

export async function memberCommandOwner(tx: SQL, accounts: Pick<Accounts, "activeMembership">, owner: MemberCommandOwner) {
  if (!owner || typeof owner !== "object") return;
  const { app, memberId, e164 } = owner;
  if (!isAppId(app?.id) || !validMemberId(memberId) || typeof e164 !== "string" || CONTROL_OR_SURROGATE.test(e164)) return;
  const canonicalPhone = normalizePhone(e164);
  if (!canonicalPhone) return;
  const binding = await accounts.activeMembership(app, { e164: canonicalPhone, personId: null });
  const personId = canonicalUuid(binding?.person?.id);
  const membershipPersonId = canonicalUuid(binding?.membership?.personId);
  if (
    !binding ||
    !personId ||
    membershipPersonId !== personId ||
    binding.membership.app !== app.id ||
    binding.membership.memberId !== memberId ||
    binding.membership.state !== "active" ||
    binding.membership.review !== null
  ) {
    return;
  }
  const [authority] = await tx<{ person_id: string }[]>`select p.id as person_id
    from platform.people p
    join platform.memberships pm
      on pm.person_id = p.id
      and pm.app_id = ${app.id}
      and pm.member_id = ${memberId}
      and pm.state = 'active'
      and pm.review is null
    join platform.phone_identities ph
      on ph.person_id = p.id
      and ph.e164 = ${canonicalPhone}
      and ph.hold is null
    where p.id = ${personId}::uuid
      and p.deleted_at is null
      and not exists (
        select 1 from platform.bans b
        where b.person_id = p.id or (p.phone_hash is not null and b.phone_hash = p.phone_hash)
      )
      and not exists (
        select 1 from platform.suppression s
        where p.phone_hash is not null and s.phone_hash = p.phone_hash
      )
    for share of p, pm, ph`;
  if (!authority) return;
  const [member] = await tx<MemberRow[]>`select home_city, home_area, prefs, participation_state from network.members where app_id=${app.id} and id=${memberId}
    and person_id=${personId}::uuid and account_status='active' and not opted_out for update`;
  return { person: binding.person, membership: binding.membership, member };
}
