import { createHash } from "node:crypto";

const referenceAlphabet = "ABCDEFGHIJKLMNOP";

function encodeReference(hex: string): string {
  return `INT-${Array.from(hex, digit => referenceAlphabet[Number.parseInt(digit, 16)]).join("")}`;
}

export function canonicalStandingReference(supplied: string): string {
  const trimmed = supplied.trim().toUpperCase();
  // Spacing around the hyphen or grouped code letters ("INT - ABCD EFGH IJKL") is the same reference.
  const upper = /^I(?:NT)?\s*-/.test(trimmed)
    ? trimmed.replace(/^(INT|I)\s*-\s*/, "$1-").replace(/\s+/g, "")
    : trimmed;
  // Only an exact legacy reference (I- plus 12 hex digits) is re-encoded;
  // anything else is left unchanged so it resolves as unknown_ref rather
  // than being mangled into a genuine reference.
  return /^I-[0-9A-F]{12}$/.test(upper) ? encodeReference(upper.slice(2)) : upper;
}

type StandingTarget = { kind: "reference"; reference: string } | { kind: "position"; position: number } | { kind: "pending" };

export type StandingIntentCommand =
  | { kind: "ListIntents"; page: number }
  | { kind: "PauseIntent" | "CloseIntent" | "ResumeIntent" | "KeepIntent"; target: StandingTarget }
  | { kind: "UndoIntent" };

export type StandingTurn = { kind: "reply"; body: string } | { kind: "silent" } | { kind: "pass" };

export type StandingKind = "want" | "intent" | "request" | "posting";
export type StandingStatus = "active" | "paused" | "waiting_on_you" | "open";

export interface StandingEntry {
  ref: string; number: number; kind: StandingKind; summary: string; status: StandingStatus; inProgress: boolean; endsAt: number | null;
}

export interface StandingView {
  entries: StandingEntry[];
  closedRecently: { ref: string; summary: string; closedAt: number }[];
  checkWithPerson: { ref: string; summary: string; reason: "said_not_wanted" | "ended_recently" }[];
}

export type AgentStandingResult =
  | { kind: "applied"; entry: StandingEntry; notice: string }
  | { kind: "unchanged"; entry: StandingEntry }
  | { kind: "refused"; reason: "unknown_ref" | "daily_limit" | "closed" | "posting" | "adults_only" };

const CHANGE_VERBS = { pause: "PauseIntent", close: "CloseIntent", resume: "ResumeIntent", unpause: "ResumeIntent", keep: "KeepIntent" } as const;

const POLITE_HEAD = /^(?:please|(?:thanks|thank you)(?: (?:so much|very much|a lot))?)[, ]+/i;
const POLITE_TAIL = /[, ]+(?:please|(?:thanks|thank you)(?: (?:so much|very much|a lot))?)([.!?]?)$/i;

const ORDINAL_WORDS: Record<string, number> = {
  first: 1, second: 2, third: 3, fourth: 4, fifth: 5, sixth: 6,
  seventh: 7, eighth: 8, ninth: 9, tenth: 10, eleventh: 11, twelfth: 12,
};
const ORDINAL_TOKEN = "(?:first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth|eleventh|twelfth|[1-9]\\d{0,2}(?:st|nd|rd|th))";

/** An ordinal position ("second", "2nd"); a wrong suffix ("2th") is not a position. */
function ordinalPosition(token: string): number | undefined {
  const word = ORDINAL_WORDS[token.toLowerCase()];
  if (word !== undefined) return word;
  const numeric = /^([1-9]\d{0,2})(st|nd|rd|th)$/i.exec(token);
  if (!numeric) return undefined;
  const position = Number(numeric[1]);
  const suffix = position % 100 >= 11 && position % 100 <= 13 ? "th"
    : position % 10 === 1 ? "st" : position % 10 === 2 ? "nd" : position % 10 === 3 ? "rd" : "th";
  return numeric[2]!.toLowerCase() === suffix ? position : undefined;
}

export function standingIntentCommand(text: string): StandingIntentCommand | undefined {
  let body = text.trim().replace(/[‘’ʼ`´]/g, "'").replace(/\s+/g, " ");
  // Courtesy phrases can stack ("thanks, please pause 2", "pause 2 please, thanks"):
  // strip heads and tails until none is left, not just one of each.
  for (;;) {
    const stripped = body.replace(POLITE_HEAD, "").replace(POLITE_TAIL, "$1");
    if (stripped === body) break;
    body = stripped;
  }
  body = body.replace(/\b(INT|I)\s*-\s*([A-P0-9](?: ?[A-P0-9]){11})\b/gi, (_whole, prefix: string, code: string) => `${prefix}-${code.replace(/ /g, "")}`);
  const list = /^(?:list|show) (?:my )?(?:standing )?intents(?: (?:page )?([1-9]\d{0,2}))?[.!?]?$/i.exec(body);
  if (list) return { kind: "ListIntents", page: Number(list[1] ?? "1") };
  const listOrdinal = new RegExp(`^(?:list|show) (?:my )?(?:standing )?intents (?:page )?(${ORDINAL_TOKEN})[.!?]?$`, "i").exec(body);
  if (listOrdinal) {
    const page = ordinalPosition(listOrdinal[1]!);
    if (page !== undefined) return { kind: "ListIntents", page };
  }
  if (/^(?:what am i looking for|what'?s active)[.!?]?$/i.test(body)) return { kind: "ListIntents", page: 1 };
  const change = /^(pause|close|resume|unpause|keep) (?:my )?(?:standing )?(?:intent )?(INT-[a-p]{12}|I-[a-f\d]{12}|[1-9]\d{0,2})[.!]?$/i.exec(body);
  if (change) {
    const kind = CHANGE_VERBS[change[1]!.toLowerCase() as keyof typeof CHANGE_VERBS];
    const named = change[2]!;
    return { kind, target: /^I(?:NT)?-/i.test(named) ? { kind: "reference", reference: canonicalStandingReference(named) } : { kind: "position", position: Number(named) } };
  }
  const ordinalChange = new RegExp(`^(pause|close|resume|keep) (?:the )?(${ORDINAL_TOKEN})(?: one| intent)?[.!]?$`, "i").exec(body);
  if (ordinalChange) {
    const position = ordinalPosition(ordinalChange[2]!);
    if (position !== undefined) {
      const kind = CHANGE_VERBS[ordinalChange[1]!.toLowerCase() as keyof typeof CHANGE_VERBS];
      return { kind, target: { kind: "position", position } };
    }
  }
  if (/^close(?: it| that)?[.!]?$/i.test(body)) return { kind: "CloseIntent", target: { kind: "pending" } };
  if (/^keep(?: it| looking)?[.!]?$/i.test(body)) return { kind: "KeepIntent", target: { kind: "pending" } };
  if (/^undo(?: it| that)?[.!]?$/i.test(body)) return { kind: "UndoIntent" };
}

export function standingIntentReference(app: string, member: string, key: string): string {
  const digest = createHash("sha256").update(JSON.stringify([app, member, key])).digest("hex");
  return encodeReference(digest.slice(0, 12));
}

const dayFormats = new Map<string, Intl.DateTimeFormat>();
const standingDate = (ms: number, tz = "America/New_York") => {
  let fmt = dayFormats.get(tz);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat("en-US", { timeZone: tz, month: "short", day: "numeric" });
    dayFormats.set(tz, fmt);
  }
  return fmt.format(new Date(ms));
};
const quoted = (summaries: readonly string[]) => summaries.map(s => `“${s}”`).join(", ");
const LINE_STATUS: Record<StandingStatus, string> = { active: "active", paused: "paused", waiting_on_you: "waiting on you", open: "open" };

export const STANDING_COPY = {
  listHeader: (app: string, page: number, pages: number) => `What you're looking for in ${app} (${page}/${pages})`,
  listLine: (e: StandingEntry, endsSoon: boolean, tz?: string) =>
    `${e.number}. ${e.summary} · ${LINE_STATUS[e.status]}${e.inProgress ? " · introduction in progress" : ""}${endsSoon && e.endsAt !== null ? ` · ends ${standingDate(e.endsAt, tz)}` : ""} · ${e.ref}`,
  listFooter: (first: number, nextPage: number | undefined) =>
    `Reply PAUSE ${first}, RESUME ${first} or CLOSE ${first}.${nextPage ? ` For more, say “list my intents ${nextPage}”.` : ""}`,
  listEmpty: (app: string) => `Nothing is active for you in ${app} right now. Tell me what you'd like to find.`,
  listPages: (pages: number) => `${pages === 1 ? "There is 1 page." : `There are ${pages} pages.`} Say “what am I looking for” to start.`,
  closed: (summaries: readonly string[]) =>
    `Closed: ${quoted(summaries)}. Reply UNDO within 24 hours to keep ${summaries.length > 1 ? "them" : "it"}.`,
  closedWithIntro: (summaries: readonly string[], released: number) =>
    `Closed: ${quoted(summaries)} and the introduction in progress.${released > 0 ? " The other person gets a short note that doesn't name you." : ""} Reply UNDO within 24 hours to turn the search back on.`,
  bookedStays: " A meeting you already booked for this stays on.",
  askFirst: (summaries: readonly string[]) =>
    `${quoted(summaries)} is paused: no new searches. An introduction for it is already in progress. Reply CLOSE to close it and that introduction, or KEEP to turn the search back on.`,
  paused: (summaries: readonly string[], inProgress: boolean) =>
    `Paused: ${quoted(summaries)}. No new searches for it. Reply UNDO to turn it back on.${inProgress ? " An introduction already in progress continues. Reply CLOSE to close that too." : ""}`,
  resumed: (summaries: readonly string[]) => `Back on: ${quoted(summaries)}.`,
  kept: (summary: string, until: number, tz?: string) => `Kept: “${summary}”. I'll keep looking until ${standingDate(until, tz)}.`,
  pausedAgain: (summaries: readonly string[]) => `Paused again: ${quoted(summaries)}.`,
  nothingToUndo: "There's nothing to undo right now. Say “what am I looking for” to see your list.",
  unknown: "I couldn't find that one. Say “what am I looking for” to see your current list.",
  staleNumber: "That list is out of date. Say “what am I looking for” to see the current one.",
  already: (summary: string, state: "paused" | "on" | "closed") => `“${summary}” is already ${state}. No change made.`,
  pausedStays: (summary: string) => `“${summary}” is paused, so I'm not looking for it now. Say “what am I looking for” to see your list and turn it back on.`,
  postingNoPause: (title: string) => `Job posts can't be paused. Say “close my ${title} post” to close it.`,
  renewal: (summary: string, deadline: number, tz?: string) =>
    `Still looking for “${summary}”? Reply KEEP to keep looking for 60 more days. If not, it ends on ${standingDate(deadline, tz)}.`,
  agentPaused: (summary: string, app: string, inProgress: boolean) =>
    `Your assistant paused “${summary}” in ${app}. No new searches for it. Reply UNDO to turn it back on.${inProgress ? " An introduction already in progress continues. Reply CLOSE to close that too." : ""}`,
  agentResumed: (summary: string, app: string) => `Your assistant turned “${summary}” back on in ${app}. Reply UNDO to pause it again.`,
};
