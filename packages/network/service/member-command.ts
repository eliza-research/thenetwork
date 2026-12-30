import type { City, ParticipationState, Preferences } from "@thenetwork/core";
import type { SQL } from "@thenetwork/core/runtime/postgres";
import { isAppId, type AppInfo } from "@thenetwork/platform/apps";
import { homeCityOf, type Accounts } from "@thenetwork/platform/accounts";
import { normalizePhone } from "@thenetwork/platform/phone";

export interface MemberCommandOwner { app: AppInfo; memberId: string; e164: string }
interface MemberRow { home_city: City; home_area: string | null; prefs: Partial<Preferences>; participation_state: ParticipationState; participation_window: unknown }

function skipServiceChoice(text: string) {
  const words = text.normalize("NFKC").toLowerCase().replace(/’/g, "'").replace(/[,.!]+/g, " ").trim().replace(/\s+/g, " ");
  return /^(?:skip(?: it| for now)?|pass(?: for now)?|none|none of (?:those|these|them)|(?:just|only) (?:the )?network|keep it open|maybe later|not (?:right )?now|(?:i(?:'m| am) )?not sure yet|not interested|i(?:'m| am) not interested in any of (?:that|those|these)|i only want to use (?:the )?network|(?:i(?:'m| am) )?just (?:checking it out|looking(?: around)?|browsing|chatting|want to chat))$/.test(words)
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
  if (kind === "age") return "I use your birth year or birthday to verify 18+ eligibility and keep the network safe. Nothing is shared publicly.";
  if (kind === "privacy") return "Your profile isn’t public. I use your choices to suggest plans and ask before an introduction. I won’t give out your number just because you joined.";
  if (kind === "support") return "For account help, a data export or deletion, text help to get our support address. Keep codes and passwords out of this thread.";
  if (kind === "undecided") return "No rush — you haven't been added to any lane yet. Chat with me anytime or jump in whenever you're ready.";
  if (kind === "skip") return "All good — you haven't been added to any lane. Everything stays private, and you can jump in whenever you're ready.";
  if (kind === "about") return "The Network helps you find things to do and people to meet for friends, dating, or work — all in this thread. Profiles stay private and both sides say yes first.";
  if (kind === "roster") return "I keep the member list private. I only introduce people after everyone agrees.";
  return undefined;
}

export type NetworkQaCommand =
  | { kind: "stats"; city?: City }
  | { kind: "how_it_works" }
  | { kind: "invite_vouch" };

const QA_CITY_MAP: Readonly<Record<string, City>> = {
  nyc: "nyc",
  "new york": "nyc",
  "new york city": "nyc",
  manhattan: "nyc",
  brooklyn: "nyc",
  sf: "sf",
  "san francisco": "sf",
  "bay area": "sf",
  "the bay area": "sf",
  "the bay": "sf",
  la: "la",
  "los angeles": "la",
  chicago: "chicago",
  chi: "chicago",
  miami: "miami",
  "south florida": "miami",
};

const QA_CITY_RE = "(?:nyc|new york(?: city)?|manhattan|brooklyn|sf|san francisco|(?:the )?bay(?: area)?|la|los angeles|chicago|chi|miami|south florida)";
const QA_STATS_COUNT_RE = new RegExp(
  `^(?:about )?how (?:many (?:people|users|members|folks|humans)(?: (?:(?:are )?(?:(?:in|on|using|use|have joined|joined) )?(?:the network|ntwrk(?:\\.party)?|this|here|the app|near me|in my (?:area|city)|around (?:here|me)|in (${QA_CITY_RE}))|(?:are there|do you have)(?: (?:in|on) (?:the network|ntwrk(?:\\.party)?|this|here|my (?:area|city)|(${QA_CITY_RE}))| near me| around (?:here|me))?))?|big is (?:the network|this|it|ntwrk(?:\\.party)?)|active is (?:the network|this|it|ntwrk(?:\\.party)?))$`,
);
const QA_STATS_PRESENCE_RE = new RegExp(
  `^(?:is (?:the network|this|ntwrk(?:\\.party)?) (?:live|active)|(?:is there |are there )?(?:anyone|anybody|any people|any members|any users|people|members) (?:else )?(?:near me|around (?:here|me)|in my (?:area|city)|in (${QA_CITY_RE}))|who(?:'s| is) (?:in|on|around) (${QA_CITY_RE}))$`,
);
const QA_HOW_IT_WORKS_RE = /^(?:how (?:does|would) (?:this|that|it|the network|ntwrk(?:\.party)?|matching|this whole thing) work|how do (?:matches|intros|introductions) work|how do i (?:use (?:this|it|the network)|get started)|what can (?:you do|i do(?: here)?)|what do you do|what do i do(?: next| now)?|what happens next|what now)$/;
const QA_INVITE_VOUCH_RE = /^(?:how (?:do|can) i (?:(?:invite|refer|vouch(?: for)?)(?: (?:a friend|my friend|friends|someone|people))?|(?:add|bring(?: in)?) (?:a friend|my friend|friends|someone|people))|can i (?:(?:invite|refer|vouch(?: for)?)(?: (?:a friend|my friend|friends|someone|people))?|(?:add|bring(?: in)?) (?:a friend|my friend|friends|someone|people))|how (?:does vouching|do vouches|do invites|do invitations) work)$/;

/**
 * Deterministic, privacy-safe Q&A parser for active members asking about live network size,
 * how The Network works, or how to invite/vouch a friend. Never intercepts matching requests
 * ("find me a climbing buddy", "anyone up for coffee?") or roster privacy probes.
 */
export function networkQaCommand(text: string): NetworkQaCommand | undefined {
  if (!text || /[\r\n]/.test(text)) return undefined;
  const words = text
    .normalize("NFKC")
    .trim()
    .toLowerCase()
    .replace(/’/g, "'")
    .replace(/[?!.]+$/, "")
    .trim()
    .replace(/\s+/g, " ");
  if (!words || words.length > 140) return undefined;
  const countMatch = QA_STATS_COUNT_RE.exec(words);
  if (countMatch) {
    const cityToken = countMatch[1] ?? countMatch[2];
    const city = cityToken ? QA_CITY_MAP[cityToken] : undefined;
    return city ? { kind: "stats", city } : { kind: "stats" };
  }
  const presenceMatch = QA_STATS_PRESENCE_RE.exec(words);
  if (presenceMatch) {
    const cityToken = presenceMatch[1] ?? presenceMatch[2];
    const city = cityToken ? QA_CITY_MAP[cityToken] : undefined;
    return city ? { kind: "stats", city } : { kind: "stats" };
  }
  if (QA_HOW_IT_WORKS_RE.test(words)) return { kind: "how_it_works" };
  if (QA_INVITE_VOUCH_RE.test(words)) return { kind: "invite_vouch" };
  return undefined;
}

export function reliabilityDisputeCommand(text: string): { kind: "dispute" | "status" } | undefined {
  const words = text.normalize("NFKC").trim().toLowerCase().replace(/’/g, "'").replace(/[?!.]+$/, "").trim().replace(/\s+/g, " ");
  if (/^(?:dispute (?:my )?(?:no[- ]?show|strike|strikes|reliability)|mistaken no[- ]?show|i (?:actually |really )?(?:showed up|attended|was there)(?:,| )?(?: that no[- ]?show was a mistake)?|that no[- ]?show was a mistake|appeal (?:my )?(?:no[- ]?show|strike|cool[- ]?off))$/.test(words)) {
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

  // A sentence-final mark is punctuation, not part of the phone/code:
  // "VOUCH K7M4P9Q2." parses like the bare command (the status commands
  // above already strip trailing [?!.] the same way).
  const target = issueMatch[1]!.trim().replace(/[.!?,;]+$/, "");
  if (!target) return { kind: "invalid", rawTarget: issueMatch[1]!.trim() };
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
  const [member] = await tx<MemberRow[]>`select home_city, home_area, prefs, participation_state, participation_window from network.members where app_id=${app.id} and id=${memberId}
    and person_id=${personId}::uuid and account_status='active' and not opted_out for update`;
  return { person: binding.person, membership: binding.membership, member, confirmedCity: homeCityOf(binding.membership.profile.homeCity) };
}

const DEALBREAKER_STOPWORDS_RE = /^(?:stop|unsubscribe|cancel|leave|pause|skip|no|nope|nah|nothing|none|texts?|messages?|joining|join)$/i;

/**
 * Extracts explicit member-stated dealbreakers / "what I don't want" phrases without ever firing on
 * ordinary opt-out, probe-decline, or consent-refusal messages ("no", "STOP", "I don't want to join").
 */
export function extractMemberDealbreakers(text: string): string[] {
  const normalized = text.normalize("NFKC").replace(/[‘’]/g, "'").trim();
  if (!normalized || normalized.length > 420 || /[?？]\s*$/.test(normalized)) return [];
  const match =
    /(?:^|[.;!\n]\s*)(?:my\s+)?deal[\s-]?breakers?(?:\s+(?:are|is))?\s*[:—–-]?\s+(.+)/i.exec(normalized)
    ?? /(?:^|[.;!\n]\s*)(?:please\s+)?(?:don'?t|do\s+not|never)\s+match\s+me\s+with\s+(.+)/i.exec(normalized)
    ?? /(?:^|[.;!\n]\s*)(?:hard\s+no(?:\s+on)?|what\s+i\s+(?:definitely\s+)?don'?t\s+want(?:\s+is|\s+are)?|things?\s+i\s+(?:definitely\s+)?don'?t\s+want(?:\s+are)?)\s*[:—–-]?\s+(.+)/i.exec(normalized);
  if (!match?.[1]) return [];
  // "Dealbreakers: none, smokers are fine" states there are none; the rest is
  // explanation, not a list to save as boundaries.
  if (/^\s*(?:none(?:\s+(?:at all|really))?|nothing|no|nah|nope|not really)\s*(?:[,;.!\u2014\u2013-]|$)/i.test(match[1])) return [];
  // The list ends where a contrast clause about the member begins:
  // "dealbreakers: smokers, but I love dogs" must not save "but I love dogs"
  // as a dealbreaker. A bare "anything but smokers" has no pronoun clause
  // after "but", so it is left untouched.
  const listText = match[1].split(/,?\s+(?:but|however)\s+(?:i|we)\b/i)[0] ?? "";
  const rawList = listText
    .replace(/\b[\w.+-]+@[\w.-]+\.[a-z]{2,}\b/gi, "")
    .replace(/\+?\d[\d\s().-]{7,}\d/g, "")
    .split(/(?:[,;\n/]+|\s+\band\b\s+|\s+\bor\b\s+)/i);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of rawList) {
    const clean = part
      .replace(/^(?:any|anyone\s+who\s+is|people\s+who\s+are)\s+/i, "")
      .replace(/[.!?]+$/g, "")
      .replace(/\s+/g, " ")
      .trim();
    if (clean.length < 2 || clean.length > 80) continue;
    if (DEALBREAKER_STOPWORDS_RE.test(clean)) continue;
    if (/\b(?:to\s+join|texts?\s+from|messages?\s+from|sign\s+up|opt\s+out)\b/i.test(clean)) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
    if (out.length >= 8) break;
  }
  return out;
}
