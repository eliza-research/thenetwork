import type { City, ParticipationState, Preferences } from "@thenetwork/core";
import type { SQL } from "@thenetwork/core/runtime/postgres";
import type { AppInfo } from "@thenetwork/platform/apps";
import type { Accounts } from "@thenetwork/platform/accounts";

export interface MemberCommandOwner { app: AppInfo; memberId: string; e164: string }
interface MemberRow { home_city: City; home_area: string | null; prefs: Partial<Preferences>; participation_state: ParticipationState; participation_window: unknown }

/** Whole questions only. An unnamed follow-up stays with the app selected by the usual router. */
export function memberQuestion(text: string) {
  const words = text.normalize("NFKC").trim().toLowerCase().replace(/’/g, "'").replace(/[?!.]+$/, "").trim().replace(/\s+/g, " ");
  if (/^(?:what is|what's) (?:the network|ntwrk\.party)$/.test(words))
    return { kind: "about", namedNetwork: true } as const;
  if (/^who (?:else )?(?:has joined|joined|is (?:in|on)) (?:the network|ntwrk\.party)$/.test(words))
    return { kind: "roster", namedNetwork: true } as const;
  const suffix = / (?:on|in) (?:the network|ntwrk\.party)$/;
  if (/^is matching on (?:the network|ntwrk\.party)$/.test(words))
    return { kind: "status", namedNetwork: true } as const;
  const question = words.replace(suffix, "");
  if (/^(?:any (?:new )?matches(?: for me)?|do i have (?:any )?(?:new )?matches|is matching (?:on|off|live|active|paused)|are (?:new )?introductions (?:on|off|paused))$/.test(question))
    return { kind: "status", namedNetwork: question !== words } as const;
  if (/^will you (?:let me know|notify me|text me) (?:when|if) i (?:have|get) a match$/.test(question))
    return { kind: "notification", namedNetwork: question !== words } as const;
  return undefined;
}

/** These answers contain no membership facts. Never list signups, even for another member. */
export function publicNetworkAnswer(kind: NonNullable<ReturnType<typeof memberQuestion>>["kind"]) {
  if (kind === "about") return "The Network helps you find things to do and people to meet. Everyone chooses whether to accept an introduction.";
  if (kind === "roster") return "I keep the member list private. I only introduce people after everyone agrees.";
  return undefined;
}

export async function memberCommandOwner(tx: SQL, accounts: Pick<Accounts, "activeMembership">, owner: MemberCommandOwner) {
  const { app, memberId, e164 } = owner;
  const binding = await accounts.activeMembership(app, { e164, personId: null });
  if (!binding || binding.membership.memberId !== memberId) return;
  const [member] = await tx<MemberRow[]>`select home_city, home_area, prefs, participation_state, participation_window from network.members where app_id=${app.id} and id=${memberId}
    and person_id=${binding.person.id} and account_status='active' and not opted_out for update`;
  return { person: binding.person, membership: binding.membership, member };
}
