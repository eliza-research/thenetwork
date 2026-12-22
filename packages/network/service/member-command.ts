import type { City, ParticipationState, Preferences } from "@thenetwork/core";
import type { SQL } from "@thenetwork/core/runtime/postgres";
import type { AppInfo } from "@thenetwork/platform/apps";
import { homeCityOf, type Accounts } from "@thenetwork/platform/accounts";
import { normalizePhone } from "@thenetwork/platform/phone";

export interface MemberCommandOwner { app: AppInfo; memberId: string; e164: string }
interface MemberRow { home_city: City; home_area: string | null; prefs: Partial<Preferences>; participation_state: ParticipationState; participation_window: unknown }

function skipServiceChoice(text: string) {
  const words = text.normalize("NFKC").toLowerCase().replace(/’/g, "'").replace(/[,.!]+/g, " ").trim().replace(/\s+/g, " ");
  return /^(?:skip|none|none of (?:those|these|them)|(?:just|only) (?:the )?network|maybe later|not (?:right )?now|not interested|i(?:'m| am) not interested in any of (?:that|those|these)|i only want to use (?:the )?network)$/.test(words)
    || /^no thank(?:s| you)(?: not (?:right )?now| maybe later)?$/.test(words);
}

/** Whole questions only. An unnamed follow-up stays with the app selected by the usual router. */
export function memberQuestion(text: string) {
  const words = text.normalize("NFKC").trim().toLowerCase().replace(/’/g, "'").replace(/[?!.]+$/, "").trim().replace(/\s+/g, " ");
  if (/^(?:what is|what's) (?:the network|ntwrk\.party)$/.test(words))
    return { kind: "about", namedNetwork: true } as const;
  if (/^who (?:else )?(?:has joined|joined|is (?:in|on)) (?:the network|ntwrk\.party)$/.test(words))
    return { kind: "roster", namedNetwork: true } as const;
  if (/^(?:how (?:can|do) i (?:change|update) my (?:phone )?number|can i change my (?:phone )?number)$/.test(words))
    return { kind:"phone",namedNetwork:false } as const;
  if (/^(?:what (?:can|should) i do (?:on my own|alone|solo|today|this weekend)|(?:can i (?:take|do) )?(?:a )?(?:quiet |solo |photo )?walk (?:by myself|on my own|alone|solo)|(?:i (?:want|only want) |give me |suggest |make me |can you (?:make|suggest) )?(?:a )?(?:safe |solo |private )?plan for (?:me|myself)(?: this week)?|do you have a plan for me this week|what is a safe plan i can do alone|i want to do something solo|i just want to look for public events|(?:give me |show me )?(?:another|different|next) (?:solo )?(?:plan|idea))$/.test(words))
    return { kind: "solo", namedNetwork: false } as const;
  if (/^(?:how (?:does|would) (?:this|that|it|the network) work|what can (?:i do here|you do)|what is this|what's this)$/.test(words))
    return { kind: "about", namedNetwork: words.endsWith("the network work") } as const;
  if (/^(?:who (?:else )?(?:has joined|joined|is here)|who can i see)$/.test(words))
    return { kind: "roster", namedNetwork: false } as const;
  if (/^(?:(?:why (?:do you |does (?:the )?network )?(?:ask for|need|want)|do i (?:need|have) to (?:share|give)) (?:to know )?(?:a |my )?(?:age|birthday|date of birth|dob|birth date)|i (?:don't|do not) want to (?:share|give) my (?:birthday|age))$/.test(words))
    return { kind: "age", namedNetwork: false } as const;
  if (/^(?:what (?:do you do|are you doing) with my (?:info|information|data|details|number)|where is my data|who (?:can|will) see (?:me|my (?:phone number|profile|data|details|number))|can (?:other members|people) see my (?:number|profile|phone number)|are you going to show people my (?:profile|work history)|will my friends see me|who gets these details|are friends private)$/.test(words))
    return { kind: "privacy", namedNetwork: false } as const;
  if (/^(?:how (?:can|do) i (?:contact support|export my data|get a copy of my data)|can i get a copy of my data|i (?:just )?want to talk to a human(?: about work)?)$/.test(words))
    return { kind: "support", namedNetwork: false } as const;
  if (/^(?:what did i join|am i (?:a member|in(?: the network)?)|(?:can you tell me )?which apps (?:i am|am i) (?:already )?in)$/.test(words))
    return { kind: "membership", namedNetwork: words.includes("network") } as const;
  if (/^(?:when (?:can|will) you introduce me|when (?:can|will) i (?:be matched|get a match)|are there (?:any )?matches)$/.test(words))
    return { kind: "status", namedNetwork: false } as const;
  if (skipServiceChoice(text)) return { kind: "skip", namedNetwork: false } as const;
  if (/^(?:i (?:don't|do not) know yet|i(?:'m| am) (?:still )?not sure(?: about (?:friends|dating|work))?|maybe (?:friends|dating|work) later|i(?:'m| am) (?:still )?thinking about (?:friends|dating|work))$/.test(words))
    return { kind: "undecided", namedNetwork: false } as const;
  if (/^(?:all|both)$/.test(words) && !/[?？]/.test(text))
    return { kind: "choice", namedNetwork: false, bare: true } as const;
  if (/^(?:all|both|what do all three do|(?:what(?:'s| is) the difference between|do you mean) friends and work|do you mean dating or work|all three|friends|friendship|dating|love|work|career)$/.test(words) && /[?？]/.test(text))
    return { kind: "choice", namedNetwork: false } as const;
  if (/^(?:what does (?:work|career|dating|love|friends|friendship) (?:include|mean)|what (?:is|are) (?:friends|dating|work)|how does (?:work|career|dating|love|friends|friendship) work|is the work app free|why would i (?:want dating|need a job)|tell me about (?:dating|friends|work))$/.test(words))
    return { kind: "choice", namedNetwork: false } as const;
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
  if (kind === "phone") return "Text CHANGE NUMBER here. The browser will ask you to verify both numbers before it moves your account.";
  if (kind === "solo") return "Tell me your city for local public events and neighborhood spots, or try a relaxed solo hour at a nearby park, cafe, or museum. No one else needs to join.";
  if (kind === "age") return "I use your birthday to check age eligibility and protect younger people. You can skip signup and ask for a solo plan.";
  if (kind === "privacy") return "Your profile isn’t public. I use your choices to suggest plans and ask before an introduction. I won’t give out your number just because you joined.";
  if (kind === "support") return "For account help, a data export or deletion, text HELP to get our support address. Keep codes and passwords out of this thread.";
  if (kind === "undecided") return "No rush. I haven’t added another service. You can decide later or ask for a solo idea.";
  if (kind === "skip") return "I didn’t sign you up for another service. You can ask for a solo idea anytime.";
  if (kind === "about") return "The Network helps you find things to do and people to meet. Each person decides whether to meet. For a solo idea, ask PLAN FOR ME.";
  if (kind === "roster") return "I keep the member list private. I only introduce people after everyone agrees.";
  return undefined;
}

/** What a dispute names: "no-show", "strike", or both words together ("reliability strike", "no-show strikes"). */
const NO_SHOW_RECORD = "(?:no[- ]?shows?|(?:(?:no[- ]?show|reliability) )?strikes?)";

/** The reliability notice asks for DISPUTE NO-SHOW. These are the same request, or the notice's own "recorded by mistake". */
const NO_SHOW_DISPUTE = new RegExp(
  `^(?:(?:please |(?:i want|i need|i would like|i'd like) to )?dispute (?:(?:my|the|this|that|these|those) )?(?:${NO_SHOW_RECORD}|reliability)`
  + `|(?:my|the|this|that|these|those) ${NO_SHOW_RECORD} (?:is|was|are|were) (?:a mistake|wrong|incorrect|(?:recorded )?by mistake|recorded (?:incorrectly|wrongly)))(?:,? (?:please|thanks|thank you))?$`,
);

export function reliabilityDisputeCommand(text: string): { kind: "dispute" | "status" } | undefined {
  const words = text.normalize("NFKC").trim().toLowerCase().replace(/’/g, "'").replace(/[?!.]+$/, "").trim().replace(/\s+/g, " ");
  if (NO_SHOW_DISPUTE.test(words) || /^(?:mistaken no[- ]?show|i (?:actually |really )?(?:showed up|attended|was there)(?:,| )?(?: that no[- ]?show was a mistake)?|appeal (?:my )?(?:no[- ]?show|strike|cool[- ]?off))$/.test(words)) {
    return { kind: "dispute" };
  }
  if (/^(?:(?:my )?reliability(?: status)?|how many strikes do i have|when do my strikes expire|why am i in cool[- ]?off)$/.test(words)) {
    return { kind: "status" };
  }
  return undefined;
}

export type MemberVouchCommand =
  | { kind: "status" }
  | { kind: "issue"; targetKind: "phone"; e164: string }
  | { kind: "issue"; targetKind: "code"; code: string }
  | { kind: "invalid"; rawTarget: string };

/**
 * Parses explicit live vouch commands without hijacking normal conversation or the
 * natural-language invite-vouch flow ("I'll vouch for Maya, known her 3 years").
 *
 * Accepted commands:
 *   - `MY VOUCHES` / `VOUCHES` / `MY VOUCH STATUS` / `VOUCH STATUS`
 *   - `VOUCH <E.164 phone>` (e.g. `VOUCH +12125550199`)
 *   - `VOUCH <short code>` (e.g. `VOUCH VCH-K7M4P9Q2` or `VOUCH K7M4P9Q2`)
 */
export function vouchMemberCommand(text: string): MemberVouchCommand | undefined {
  const rawTrimmed = text.normalize("NFKC").trim();
  if (!rawTrimmed || /[\r\n]/.test(rawTrimmed)) return undefined;

  const lowerWords = rawTrimmed
    .toLowerCase()
    .replace(/’/g, "'")
    .replace(/[?!.]+$/, "")
    .trim()
    .replace(/\s+/g, " ");
  if (/^(?:my\s+vouches|vouches|my\s+vouch(?:\s+(?:status|balance|allowance|code))?|vouch\s+status)$/.test(lowerWords)) {
    return { kind: "status" };
  }

  if (/^vouch$/i.test(rawTrimmed)) {
    return { kind: "invalid", rawTarget: "" };
  }

  const issueMatch = /^vouch\s+(.+)$/i.exec(rawTrimmed);
  if (!issueMatch) return undefined;

  const target = issueMatch[1]!.trim();
  // Never hijack conversational phrases like "vouch for Maya" or multi-word prose sentences.
  if (/^for\b/i.test(target)) return undefined;

  // 1. E.164 phone (starts with `+`, allowing standard spaces/dashes/parens in the phone number)
  if (target.startsWith("+")) {
    const e164 = normalizePhone(target);
    if (e164) return { kind: "issue", targetKind: "phone", e164 };
    return { kind: "invalid", rawTarget: target };
  }

  // Only single-token targets beyond `+1 ...` phones can be short codes or invalid phone/code attempts.
  if (/\s/.test(target)) {
    // Allow formatted numeric-only phone attempts like `VOUCH (212) 555-0199` or `VOUCH 212 555 0199`
    if (/^[0-9().\-\s]+$/.test(target)) {
      const e164 = normalizePhone(target);
      if (e164) return { kind: "issue", targetKind: "phone", e164 };
      return { kind: "invalid", rawTarget: target };
    }
    return undefined;
  }

  // 2. Numeric-only single token (e.g. `12125550199` or invalid `12345`)
  if (/^[0-9().-]+$/.test(target)) {
    const e164 = normalizePhone(target);
    if (e164) return { kind: "issue", targetKind: "phone", e164 };
    return { kind: "invalid", rawTarget: target };
  }

  // 3. Explicit `VCH-` / `VCH_` prefixed short code
  if (/^vch[-_]/i.test(target)) {
    const stripped = target.replace(/^vch[-_]/i, "").toUpperCase();
    if (/^[A-Z2-9]{6,12}$/.test(stripped)) {
      return { kind: "issue", targetKind: "code", code: stripped };
    }
    return { kind: "invalid", rawTarget: target };
  }

  // 4. Bare short code containing at least one digit (e.g. `K7M4P9Q2`), or explicit all-caps 6-12 char code
  //    when command verb was also uppercase (`VOUCH BADCODE`), while leaving `vouch Maya` / `vouch him` untouched.
  const hasDigit = /\d/.test(target);
  if (hasDigit) {
    const upper = target.toUpperCase();
    if (/^[A-Z2-9]{6,12}$/.test(upper)) {
      return { kind: "issue", targetKind: "code", code: upper };
    }
    return { kind: "invalid", rawTarget: target };
  }

  const verbWasUppercase = rawTrimmed.startsWith("VOUCH ");
  if (verbWasUppercase && /^[A-Z]{6,12}$/.test(target)) {
    return { kind: "issue", targetKind: "code", code: target };
  }
  if (/[^a-zA-Z]/.test(target) && verbWasUppercase) {
    return { kind: "invalid", rawTarget: target };
  }

  return undefined;
}

export async function memberCommandOwner(tx: SQL, accounts: Pick<Accounts, "activeMembership">, owner: MemberCommandOwner) {
  const { app, memberId, e164 } = owner;
  const binding = await accounts.activeMembership(app, { e164, personId: null });
  if (!binding || binding.membership.memberId !== memberId) return;
  const [member] = await tx<MemberRow[]>`select home_city, home_area, prefs, participation_state, participation_window from network.members where app_id=${app.id} and id=${memberId}
    and person_id=${binding.person.id} and account_status='active' and not opted_out for update`;
  return { person: binding.person, membership: binding.membership, member, confirmedCity: homeCityOf(binding.membership.profile.homeCity) };
}
