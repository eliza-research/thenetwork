import { appMayText } from "@thenetwork/core/rules/carrierConsent";
import { appLeaveNamesDomain, KEYWORDS, keywordKey, optOutPhrase as coreOptOutPhrase, readAppLeaveName, stopCourtesyLanguage, stopStatementIsDirect } from "../../core/src/replies.ts";
import { type AppId, type AppInfo, APPS } from "./apps.ts";

export type ConsentState = "opted_in" | "opted_out";
export type StopScope = "app" | "global";

export interface ConsentEvent {
  e164: string;
  /** null = every app. */
  app: AppId | null;
  line?: string | null;
  state: ConsentState;
  source: string;
  wording?: string | null;
  /** The version of the canonical opt-in wording (apps.ts ConsentText), when the event is a web opt-in. */
  wordingVersion?: string | null;
  /** A global STOP: the app its confirmation named ("Reply START to resume <app>"). START after it resumes that app. */
  namedApp?: AppId | null;
  /** The inbound message (or request) that caused it: a retry of the same message writes no second event. */
  ref?: string | null;
  at: number;
}

/** The last event for the app and the last global event (the two rows the ledger reads). */
export interface ConsentLast { app?: ConsentEvent; global?: ConsentEvent }

/** The consent state for one app from the two last events. No event = not opted in. */
export function resolveConsent(last: ConsentLast): ConsentState | undefined {
  const { app, global } = last;
  if (!app) return global?.state === "opted_out" ? "opted_out" : undefined;
  if (!global || global.state === "opted_in") return app.state;
  // A global opt-out. Only a newer opt-in for this app (START on its line, a new join) beats it.
  // spec/carrierConsent.md, "A global STOP beats an older or simultaneous app opt-in"
  return appMayText(app.state === "opted_in", true, app.at, global.at) ? "opted_in" : "opted_out";
}

/**
 * True when a global STOP is currently blocking this app (a global opt-out exists
 * and has not been superseded by a strictly newer app opt-in).
 */
export function isGloballyStopped(last: ConsentLast): boolean {
  const { app, global } = last;
  if (!global || global.state !== "opted_out") return false;
  if (!app || app.state !== "opted_in") return true;
  return !appMayText(true, true, app.at, global.at);
}

/**
 * True when this app is opted out ONLY because of an app-scoped `leave <app>`
 * (not an active global STOP and not an under-age decline).
 */
export function isAppScopedLeaveOptOut(last: ConsentLast): boolean {
  return resolveConsent(last) === "opted_out"
    && !isGloballyStopped(last)
    && last.app?.state === "opted_out"
    && last.app.source === "leave";
}

/** Pick the two last events from a list (the memory store and tests). Ties go to the later entry. */
export function lastEvents(events: readonly ConsentEvent[], e164: string, app: AppId): ConsentLast {
  const out: ConsentLast = {};
  const wanted = e164.trim();
  for (const e of events) {
    if (e.e164.trim() !== wanted) continue;
    if (e.app === app && (!out.app || e.at >= out.app.at)) out.app = e;
    if (e.app === null && (!out.global || e.at >= out.global.at)) out.global = e;
  }
  return out;
}

// Keywords: the one table and the free-text opt-out reading live in packages/core/src/replies.ts.
const STOP_ALL_WORDS = new Set<string>(KEYWORDS.stopAll);
const STOP_WORDS = new Set<string>([...KEYWORDS.stop, ...KEYWORDS.stopPolite]);
const START_WORDS = new Set<string>(KEYWORDS.start);
const HELP_WORDS = new Set<string>(KEYWORDS.help);
const SPANISH_STOP_WORDS = new Set<string>(KEYWORDS.stopEs);
const STOP_TAIL_EN = new Set<string>(KEYWORDS.stopTail);
const STOP_TAIL_ES = new Set<string>(KEYWORDS.stopTailEs);
const REPEATED_SPANISH_STOP = new RegExp(`^(${KEYWORDS.stopEs.join("|")})(?: \\1)+$`);

function scanRepeatedStop(stop: string): { reading?: "stop" | "stop_all"; consumed: number; next?: string } {
  const tokens = stop.split(" ");
  const unitLanguages = new Set<string>();
  const tailLanguages = new Set<string>();
  let units = 0;
  let stopAll = false;
  let i = 0;
  while (i < tokens.length) {
    const pair = tokens.slice(i, i + 2).join(" ");
    if (pair === "STOP ALL") {
      units++;
      stopAll = true;
      unitLanguages.add("en");
      i += 2;
    } else if (tokens[i] === "STOP" || tokens[i] === "STOPALL") {
      units++;
      stopAll ||= tokens[i] === "STOPALL";
      unitLanguages.add("en");
      i++;
    } else if (tokens[i] === "ALTO") {
      units++;
      unitLanguages.add("es");
      i++;
    } else if (STOP_TAIL_EN.has(pair) || STOP_TAIL_ES.has(pair)) {
      if (STOP_TAIL_EN.has(pair) && !STOP_TAIL_ES.has(pair)) tailLanguages.add("en");
      if (STOP_TAIL_ES.has(pair) && !STOP_TAIL_EN.has(pair)) tailLanguages.add("es");
      i += 2;
    } else if (STOP_TAIL_EN.has(tokens[i]!) || STOP_TAIL_ES.has(tokens[i]!)) {
      if (STOP_TAIL_EN.has(tokens[i]!) && !STOP_TAIL_ES.has(tokens[i]!)) tailLanguages.add("en");
      if (STOP_TAIL_ES.has(tokens[i]!) && !STOP_TAIL_EN.has(tokens[i]!)) tailLanguages.add("es");
      i++;
    } else {
      return { consumed: i, next: tokens[i] };
    }
  }
  if (!units || [...tailLanguages].some(language => !unitLanguages.has(language))) return { consumed: i };
  return { reading: stopAll ? "stop_all" : "stop", consumed: i };
}

function repeatedOrInsistedStop(key: string, text: string): "stop" | "stop_all" | undefined {
  const stop = key.replace(/^I (?:(?:ALREADY|JUST) )?SAID | I SAID$/g, "");
  if (stop !== key && !stopStatementIsDirect(text)) return undefined;
  const scanned = scanRepeatedStop(stop);
  if (scanned.reading) return scanned.reading;
  if (scanned.consumed && stop.length > 256 && !["QUIT", "END", "PARA", "PARAR", "BASTA", "DETENER", "NO"].includes(scanned.next ?? "")) return undefined;
  if (stopCourtesyLanguage(stop) || REPEATED_SPANISH_STOP.test(stop)) return "stop";
  return undefined;
}

export type Keyword = "stop" | "stop_all" | "start" | "help";

export function detectKeyword(text: string): Keyword | undefined {
  const k = keywordKey(text);
  const repeated = repeatedOrInsistedStop(k, text);
  if (repeated) return repeated;
  if (STOP_ALL_WORDS.has(k)) return "stop_all";
  // "STOPP", "STOOOP": a misspelt STOP is still a STOP.
  if (STOP_WORDS.has(k) || SPANISH_STOP_WORDS.has(k) || /^S+T+O+P+$/.test(k) || optOutPhrase(text)) return "stop";
  if (START_WORDS.has(k)) return "start";
  if (HELP_WORDS.has(k)) return "help";
  return undefined;
}

/** True when a short message asks, in the person's own words, to stop getting texts (core optOutPhrase; a per-app leave is not one). */
export function optOutPhrase(text: string): boolean {
  return coreOptOutPhrase(text, t => leaveTarget(t) !== undefined);
}

const EXPLICIT_LEAVE_VERB_RE = /^\s*(?:(?:ok|okay|hey|yes|yeah)\s+)?(?:please\s+|pls\s+|plz\s+)?(?:(?:can|could)\s+you\s+(?:please\s+)?|(?:i\s+(?:want|need)\s+to|i\s+wanna|i'?d\s+like\s+to)\s+)?(?:leave|quit|exit|unsubscribe(?:\s+from|\s+me\s+from)?)\s+/i;

/** "leave love", "leave dating", "leave slop.date", "stop love", "quit career", "leave the network": the app to leave (that app only), or undefined. */
export function leaveTarget(text: string, apps: Record<AppId, Pick<AppInfo, "id" | "domain" | "name">> = APPS): AppId | undefined {
  const leave = readAppLeaveName(text);
  if (!leave) return undefined;
  const direct = Object.values(apps).find(a => leave.name === a.id || appLeaveNamesDomain(leave, a.domain)
    || leave.name === a.name.toLowerCase().replace(/^the /, ""))?.id;
  if (direct) return direct;
  if (EXPLICIT_LEAVE_VERB_RE.test(text)) {
    if (leave.name === "dating" && "love" in apps) return "love";
    if ((leave.name === "work" || leave.name === "business") && "career" in apps) return "career";
  }
  return undefined;
}

/** The consent event and the reply for a keyword received on an app's line. HELP writes no event. */
export function keywordEvent(kw: Keyword, e164: string, app: AppInfo, at: number, opts: { line?: string; ref?: string } = {}): { event?: ConsentEvent; reply: string } {
  const base = { e164: e164.trim(), line: opts.line?.trim() || null, at, source: `keyword:${kw}`, ref: opts.ref?.trim() || null };
  switch (kw) {
    case "stop":
    case "stop_all":
      return { event: { ...base, app: null, state: "opted_out", namedApp: app.id }, reply: app.brand.stop };
    case "start":
      return { event: { ...base, app: app.id, state: "opted_in", wording: "START keyword" }, reply: app.brand.start };
    case "help":
      return { reply: app.brand.help };
  }
}
