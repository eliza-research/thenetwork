import { createHash } from "node:crypto";

const referenceAlphabet = "ABCDEFGHIJKLMNOP";

function encodeReference(hex: string): string {
  return `INT-${Array.from(hex, digit => referenceAlphabet[Number.parseInt(digit, 16)]).join("")}`;
}

export function canonicalStandingReference(supplied: string): string {
  const upper = supplied.trim().toUpperCase();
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

export function standingIntentCommand(text: string): StandingIntentCommand | undefined {
  const body = text.trim().replace(/[‘’ʼ`´]/g, "'").replace(/\s+/g, " ")
    .replace(POLITE_HEAD, "")
    .replace(POLITE_TAIL, "$1");
  const list = /^(?:list|show) (?:my )?(?:standing )?intents(?: (?:page )?([1-9]\d{0,2}))?[.!?]?$/i.exec(body);
  if (list) return { kind: "ListIntents", page: Number(list[1] ?? "1") };
  if (/^(?:what am i looking for|what'?s active)[.!?]?$/i.test(body)) return { kind: "ListIntents", page: 1 };
  const change = /^(pause|close|resume|unpause|keep) (?:my )?(?:standing )?(?:intent )?(INT-[a-p]{12}|I-[a-f\d]{12}|[1-9]\d{0,2})[.!]?$/i.exec(body);
  if (change) {
    const kind = CHANGE_VERBS[change[1]!.toLowerCase() as keyof typeof CHANGE_VERBS];
    const named = change[2]!;
    return { kind, target: /^I(?:NT)?-/i.test(named) ? { kind: "reference", reference: canonicalStandingReference(named) } : { kind: "position", position: Number(named) } };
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
  listHeader: (app: string, page: number, pages: number) => {
    const total = Number.isSafeInteger(pages) && pages > 0 ? pages : 1;
    const current = Number.isSafeInteger(page) && page > 0 ? Math.min(page, total) : 1;
    return `What you're looking for in ${app.trim() || "this app"} (${current}/${total})`;
  },
  listLine: (e: StandingEntry, endsSoon: boolean, tz?: string) =>
    `${e.number}. ${e.summary} · ${LINE_STATUS[e.status]}${e.inProgress ? " · introduction in progress" : ""}${endsSoon && e.endsAt !== null ? ` · ends ${standingDate(e.endsAt, tz)}` : ""} · ${e.ref}`,
  listFooter: (first: number, nextPage: number | undefined) => {
    const start = Number.isSafeInteger(first) && first > 0 ? first : 1;
    const next = nextPage !== undefined && Number.isSafeInteger(nextPage) && nextPage > 0 ? nextPage : undefined;
    return `Reply PAUSE ${start}, RESUME ${start} or CLOSE ${start}.${next ? ` For more, say “list my intents ${next}”.` : ""}`;
  },
  listEmpty: (app: string) => `Nothing is active for you in ${app.trim() || "this app"} right now. Tell me what you'd like to find.`,
  listPages: (pages: number) => {
    const total = Number.isSafeInteger(pages) && pages > 0 ? pages : 1;
    return `${total === 1 ? "There is 1 page." : `There are ${total} pages.`} Say “what am I looking for” to start.`;
  },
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
