import type { City, ParticipationState, Preferences } from "@thenetwork/core";
import type { SQL } from "@thenetwork/core/runtime/postgres";
import type { AppInfo } from "@thenetwork/platform/apps";
import type { Accounts } from "@thenetwork/platform/accounts";

export interface MemberCommandOwner { app: AppInfo; memberId: string; e164: string }
interface MemberRow { home_city: City; home_area: string | null; prefs: Partial<Preferences>; participation_state: ParticipationState; participation_window: unknown }

export async function memberCommandOwner(tx: SQL, accounts: Pick<Accounts, "activeMembership">, owner: MemberCommandOwner) {
  const { app, memberId, e164 } = owner;
  const binding = await accounts.activeMembership(app, { e164, personId: null });
  if (!binding || binding.membership.memberId !== memberId) return;
  const [member] = await tx<MemberRow[]>`select home_city, home_area, prefs, participation_state, participation_window from network.members where app_id=${app.id} and id=${memberId}
    and person_id=${binding.person.id} and account_status='active' and not opted_out for update`;
  return { person: binding.person, membership: binding.membership, member };
}
