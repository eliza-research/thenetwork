// peon.biz job postings and job seats in the ConsentNetwork (#9). Pure: no I/O, no clock, no
// randomness. The SQL side (rows, the staff API) is packages/network/service/postings.ts.
//
//   JobPosting    one job a hiring manager (a peon member: an adult, active, opted in to work
//                 matching) owns: a title, openings, a pay range (required: the pack never proposes a
//                 job without one), the work model and area, must-haves and nice-to-haves. It is stored
//                 as rows the engine already reads (postingFacts): an intent "Hire: <title>" (details
//                 "peon:job") and facets tagged `peon:posting:<id>` on the manager. The snapshot turns
//                 each active posting into a job seat `job:<id>` (engine peonSeats), so a posting
//                 persists across restarts with the member's other rows.
//   intake        a text in a handled turn ("We're hiring a data analyst, 2 openings, $90k-$120k, hybrid
//                 in Brooklyn, must have SQL"): rules only, never an LLM's open-turn output. The
//                 Network reads the post back and saves it only after the manager's yes (postingIntake).
//                 "Close my data analyst post" / "we filled it" is read back and closed the same way.
//   seat copy     the candidate-first probe, the manager's blind review of a candidate who said yes
//                 (must-have checkmarks, never a score, never a name), the intro after both yeses, and
//                 the check-in. Every text still goes through the Network's leak guard.
import { CITIES, isCity, parseReply, resolveCity, timeZoneLabel, type Category, type City, type Facet, type Intent, type MemberId, type WorldSnapshot } from "@thenetwork/core";
import { maxOpenings, missingPostingFields, openingCountNeedsCorrection, openingsInRange, payRangeAllowed, postingJobTypeAllowed, postingNeedsArea, postingTimezoneAllowed } from "../../core/src/generated/postingPolicy.ts";
import { isSeatId, postingIdOf, seatIdOf, seatOwnerOf } from "@thenetwork/engine";
import type { EngineInput } from "@thenetwork/engine";
import { JOB_INTENT, JOB_TYPES, T, type BusinessJobType, type PeonMode } from "@thenetwork/engine/src/packs/peon/schema.ts";
import { NEVER_ASKS, SEAT_RELAY_OPTION } from "@thenetwork/engine/src/packs/peon/copy.ts";
import { NEIGHBORHOODS } from "./geo.ts";

export interface JobPosting {
  id: string; managerId: MemberId; title: string;
  /** Role family (a lower-case id, e.g. data_analyst); default: the title as an id. */
  family: string; seniority?: number;
  jobType?: BusinessJobType;
  timezone?: string;
  openings: number; payMin: number; payMax: number;
  mode: PeonMode; area?: string; city?: City;
  must: { skill: string; level: number }[]; nice: string[];
  sponsors?: boolean;
  status: "active" | "closed";
  /** Why it closed: the manager or staff closed it, or it was filled. */
  closedReason?: "closed" | "filled";
  createdAt: number; updatedAt: number;
}

/** What a manager said so far (plain JSON in MemberState.posting). `close`: the draft closes `id`. */
export interface PostingDraft {
  id?: string; close?: boolean;
  closeReason?: JobPosting["closedReason"];
  /** Keep the edits while asking which posting to update. */
  chooseUpdate?: boolean;
  /** The exact saved posting shown in an update or close read-back (postingRevision). */
  revision?: string;
  title?: string; family?: string; seniority?: number; jobType?: BusinessJobType; timezone?: string; openings?: number; payMin?: number; payMax?: number;
  mode?: PeonMode; area?: string; city?: City; must?: { skill: string; level: number }[]; nice?: string[]; sponsors?: boolean;
  /** Questions asked for this draft (at most 2 before it is dropped). */
  asks?: number;
  /** The field the last question asked for; only a reply to "What's the job title?" can be a bare title. */
  asked?: "title" | "pay" | "openings" | "area";
  /** Read back in full: the manager's yes saves it. */
  ready?: boolean;
}

/** A manager's posting as the Network sees it in the snapshot (seat members). */
export interface PostingRef { id: string; seat: MemberId; title: string; active: boolean; openings: number }

export const MAX_OPENINGS = maxOpenings;
const slug = (s: string) => s.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 48);
const WORDS: Record<string, number> = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19,
  twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90, a: 1, an: 1,
};
const COUNT_UNIT = "(?:one|two|three|four|five|six|seven|eight|nine)";
const COUNT_UNDER_HUNDRED = `(?:(?:twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety)(?:(?:-|\\s+)${COUNT_UNIT})?|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|${COUNT_UNIT})`;
const CARDINAL_COUNT = `(?:(?:a|${COUNT_UNIT})(?:-|\\s+)hundred(?:(?:-|\\s+)(?:and(?:-|\\s+))?${COUNT_UNDER_HUNDRED})?|${COUNT_UNDER_HUNDRED})`;
const OPENING_NUMBER = "[+-]?\\d+(?:[.,/–—-]\\d+)*(?:e[+-]?\\d+)?";
export const MULTIPLIER_COUNT = String.raw`${OPENING_NUMBER}\s*[x×]`;
const DOZEN_COUNT = String.raw`(?:(?:half(?:[-\s]+a)?|(?:a\s+)?couple|a|zero|${MULTIPLIER_COUNT}|${OPENING_NUMBER}|${CARDINAL_COUNT}(?:\s+and\s+a\s+half)?)[-\s]+)?dozen`;
export const SPELLED_COUNT = `(?:${DOZEN_COUNT}|${CARDINAL_COUNT})`;
const OPENING_COUNT = `(?:${OPENING_NUMBER}|${MULTIPLIER_COUNT}|zero|no|${SPELLED_COUNT})`;
const LABELED_OPENING_COUNT = new RegExp(`(?<![\\w.+/–—-]|\\$\\s*)(?<!\\b(?:several|few|many|some|multiple)\\s+)(${OPENING_COUNT})\\s+(open(?:ing)?s?|roles?|seats?|positions?|hires?|people|spots?)\\b`, "i");
const AUDIENCE_PEOPLE = /\b(?:for(?:\s+(?:a|an|the)\s+(?:party|event|group|wedding|dinner|lunch|gathering)\s+of)?|serving|serves|hosting|feeding|expecting|teach(?:ing)?|train(?:ing)?|coach(?:ing)?|interview(?:ing)?|tutor(?:ing)?|helping|party of|group of|event of|team of|staff of|company of|department of|crew of)\s*$/i;
const SEEKING_PEOPLE = /\b(?:need|want|looking|seeking|hiring|hire)(?:\s+for)?\s*$/i;
const MULTIPLIED_OPENING_COUNT = new RegExp(`\\bx\\s*(${OPENING_NUMBER})(?![\\w+/-]|[.,]\\d)`, "i");
const REFUSED_OPENINGS = new RegExp(
  String.raw`\b(?:not|rather than|instead of)\s+(?:${LABELED_OPENING_COUNT.source}|${MULTIPLIED_OPENING_COUNT.source})`,
  "gi",
);
const TITLE_OPENING_COUNT = new RegExp(`\\bhiring\\s+(${SPELLED_COUNT}|${MULTIPLIER_COUNT}|\\d+)\\s+(?!(?:open(?:ing)?s?|roles?|seats?|positions?|hires?|people|spots?|to|or)\\b)(?=[a-z][a-z /&+.-]*?(?:\\s*(?:[,.;(]|$|\\$)|\\s+(?:(?:in|at|for|with|between(?=\\s+[$\\d])|paying|pay|remote|hybrid|on-?site|in-office)\\b|x\\s?\\d)))`, "i");
const OPENING_COUNT_ANSWER = new RegExp(`^${OPENING_COUNT}$`, "i");
const NEW_GRAD = "(?:new|recent)[- ]grad(?:uate)?s?";
const SENIORITY: [RegExp, number][] = [[/\b(interns?|entry[- ]level|junior|jr)\b/i, 1], [/\b(mid[- ]level|mid)\b/i, 2], [/\b(senior|sr)\b/i, 3], [/\b(staff|lead)\b/i, 4], [/\bprincipal\b/i, 5], [new RegExp(String.raw`\b${NEW_GRAD}\b`, "i"), 1]];
const BOROUGHS = ["manhattan", "brooklyn", "queens", "bronx", "staten island"];
function refusedRole(role: string): RegExp {
  return new RegExp(String.raw`\b(?:(?:(?:no[- ]+(?:longer\s+)?|(?:not|never|non)[- ]+)|(?:isn['’]?t|aren['’]?t|wasn['’]?t|weren['’]?t)\s+|(?:don['’]?t|do not|won['’]?t|will not|doesn['’]?t|does not)\s+(?:want|hire|accept)\s+)(?:(?:looking for|seeking|hiring) )?(?:an? )?${role}|${role} (?:(?:(?:are|is) )?not|isn['’]?t|aren['’]?t) (?:allowed|accepted|considered|eligible|available|wanted|needed))\b`, "gi");
}
const REFUSED_CONTRACT = refusedRole("(?:independent )?contract(?:ors?)?");
const REFUSED_INTERN = refusedRole("(?:(?:paid|unpaid|spring|summer|fall|winter) ){0,2}intern(?:ship)?s?");
const REFUSED_NEW_GRAD = refusedRole(NEW_GRAD);
const ROLE_NAME = `(?:intern(?:ship)?s?|contractors?|${NEW_GRAD})`;
const COLLEAGUE = String.raw`(?:(?!(?:and|or)\b)[\w-]+ ){0,3}${ROLE_NAME}\b`;
const OTHER_ROLES = new RegExp(
  String.raw`\b(?:mentor(?:s|ing)?|train(?:s|ing)?|support(?:s|ing)|(?:to|will) support|manag(?:es?|ing)|supervis(?:es?|ing)|(?:manager|supervisor) for|work(?:s|ing)? with|previous|prior|former) ${COLLEAGUE}(?: (?:and|or) ${COLLEAGUE})*|\b${ROLE_NAME} (?:experience|program|mentor|supervisor|coordinator)\b`,
  "gi",
);
const MODE = "remote|hybrid|on-?site|in[- ]office|in person|work(?:ing)?[- ]from[- ]home|wfh";
const REFUSED_MODE = new RegExp(`\\b(?:(?:not|no)(?:\\s+longer)?\\s+(?:fully\\s+)?|non[- ])(?:${MODE})\\b(?:\\s+(?:or|nor)\\s+(?:${MODE})\\b)*`, "gi");
const REFUSED_REMOTE =
  /\b(?:(?:not|no)(?:\s+longer)?\s+(?:fully\s+)?|non[- ])(?:remote|work(?:ing)?[- ]from[- ]home|wfh)\b|\b(?:work(?:ing)?[- ]from[- ]home|wfh)\s+(?:is\s+)?(?:not|isn't|isnt)\s+(?:available|possible|offered|allowed|an option)\b|\b(?:can['’]t|cannot|couldn['’]t|won['’]t)\s+work(?:ing)?[- ]from[- ]home\b/i;
const REFUSED_WFH =
  /\b(?:work(?:ing)?[- ]from[- ]home|wfh)\s+(?:is\s+)?(?:not|isn't|isnt)\s+(?:available|possible|offered|allowed|an option)\b|\b(?:can['’]t|cannot|couldn['’]t|won['’]t)\s+work(?:ing)?[- ]from[- ]home\b/gi;

const UNAVAILABLE_MODES = new RegExp(
  String.raw`\b((?:${MODE})(?:\s+(?:or|nor)\s+(?:${MODE}))*)\s+(?:work\s+)?(?:is\s+)?(?:unavailable|(?:not|isn['’]?t|no longer) (?:available|possible|offered|allowed|an option))\b`,
  "gi",
);

export function normalizeWorkMode(text: string): string {
  return text
    .replace(/\b(?:on site|office[- ]based|on[- ]premises)\b/gi, "onsite")
    .replace(/\b(?:telecommut(?:e|ing)|work(?:ing)?[- ]from[- ]anywhere)\b/gi, "wfh")
    .replace(/\b(?:can['’]?t|can ?not|couldn['’]?t|won['’]?t|will not|not allowed to)(?: be able to)? (?:(?:work )?remotely|wfh)\b/gi, "not remote")
    .replace(/\b(?:work(?:ing)? )?remotely\b/gi, "remote")
    .replace(/\b(?:not|never)\s+(?:an?\s+)?(remote|hybrid|on-?site|onsite|wfh|work(?:ing)?[- ]from[- ]home)\s+(?:role|position|job|gig|arrangement|option)\b/gi, "not $1")
    .replace(/\b(?:do not|don't|does not|doesn't|cannot|can't|can not|won't|will not|never)\s+(?:offer|provide|allow)\s+(?:an?\s+)?(remote|hybrid|on-?site|onsite|wfh|work(?:ing)?[- ]from[- ]home)(?:\s+(?:work|arrangement|option))?\b/gi, "not $1")
    .replace(UNAVAILABLE_MODES, "not $1");
}

export function readWorkMode(modeText: string, fallbackOnsite: boolean, onsite = /\b(?:on-?site|in[- ]office|in person)\b/i): PeonMode | undefined {
  if (/\bremote\b/i.test(modeText)) return "remote";
  if (/\bhybrid\b/i.test(modeText)) return "hybrid";
  if (onsite.test(modeText)) return "onsite";
  if (/\b(?:work(?:ing)?[- ]from[- ]home|wfh)\b/i.test(modeText)) return "remote";
  return fallbackOnsite ? "onsite" : undefined;
}

const SPONSORING = "sponsoring(?=$|[.,;!?]| (?:visas?|candidates?|applicants?)\\b)";
const NO_SPONSORSHIP = new RegExp(String.raw`\bno (?:visa )?sponsorship(?: available)?\b|\b(?:visa )?sponsorship (?:is )?(?:(?:not|no longer) (?:available|provided|offered)|unavailable)\b|\b(?:do not|don't|does not|doesn't|cannot|can't|can not|unable to|won't|will not|no longer|never) (?:(?:offer|provide) (?:visa )?sponsorship|sponsor)\b|\b(?:cant|wont|dont) sponsor\b|(?:\bnot|\bno longer|\bnever|n't) (?:(?:offering|providing) (?:visa )?sponsorship\b|${SPONSORING})`, "gi");
const SPONSORSHIP_OFFER = new RegExp(String.raw`\b(?:can|will|we) sponsor\b|\bsponsorship (?:is )?(?:available|ok|yes|provided|offered)\b|\b(?:we(?: are|'re)?|can|will) (?:now )?(?:offer|provide|offering|providing) (?:visa )?sponsorship\b|\bwe(?: are|'re) (?:now )?${SPONSORING}`, "i");
const PAY_RANGE = /(?<![\w.,])(\$?\s*(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?\s*k?)\s*(?:-|–|—|to)\s*(\$?\s*(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?\s*k?)(?!\w|[.,]\d)/gi;
const PAY_BETWEEN = /\bbetween\s+(\$?\s*(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?\s*k?)\s+and\s+(\$?\s*(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?\s*k?)(?!\w|[.,]\d)/gi;
const NON_YEARLY_PAY_LEAD = /\b(?:(?:hourly|daily|weekly|bi[- ]?weekly|monthly)(?:\s+(?:pay|rate|salary|compensation))?|(?:bonus|relocation|commission|equity|stock(?:\s+options?)?|options?|rsus?|travel|training|education)(?:\s+(?:target|grant|budget|package|allowance))?)(?:\s+(?:is|of))?\s*[:=]?\s*$/i;
const NON_YEARLY_PAY_TAIL = /^\s*(?:(?:\/\s*|(?:per|an?|every)\s+)(?:hr|hour|day|wk|week|(?:two|2)\s+weeks|mo|month)|hourly|daily|weekly|bi[- ]?weekly|monthly|(?:(?:sign[- ]?on|signing|one[- ]time)\s+)?bonus)\b/i;
const STATED_PAY = /(?<![\w.,])(?!401\s*k\b)(?:\$\s*\d[\d,.]*\s*k?|\d+(?:\.\d+)?\s*k)\b/i;
const BARE_PLACE_CLAUSE = /\b(?:in|near)\s+([a-z][a-z '.-]{1,32}?)(?=\s*(?:[,.;!?]|$)|\s+(?:but|where|paying|must|nice|with|for|and)\b|\$)/i;
const IDIOM_IN = /\b(?:(?:i'?m|im|we'?re|we are|you'?re)\s+in|count\s+(?:me|us)\s+in)\b/gi;
const NON_PLACE_WORD = /^(?:a|an|the|my|our|your|his|her|their|its|this|that|these|those|any|some|no|every|each|all|both|one|two|three|four|five|six|seven|eight|nine|ten|once|first|last|best|worst|least|most|present|future|term|short|brief|summary|general|total|full|part|advance|addition|case|fact|truth|order|time|weeks?|months?|days?|years?|hours?|minutes?|seconds?|january|february|march|april|may|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sep|sept|oct|nov|dec|spring|summer|fall|autumn|winter|person|office|house|work|home|lunch|dinner|meetings?|transit|sales|finance|marketing|engineering|operations|ops|tech|retail|hospitality|healthcare|production|english|spanish|mind|theory|practice|principle|detail|particular|return|touch|sync|line|step|good|great|fine|lol|lmao|haha|plz|please|thanks|thx|ty)\b/i;
const BENIGN_POSTING_CONFIRM = /\b(?:why (?:the (?:hell|heck) )?not|not a problem|no (?:problem|probs?|worries|doubt|questions?|changes?(?:\s+needed)?|edits?|notes?|issues?|complaints?|adjustments?)|nothing to (?:change|fix|edit|add)|(?:don'?t|do not) change (?:anything|a thing)|without (?:a )?(?:doubt|hesitation|question)|can(?:'t|not) wait)\b/gi;
const QUALIFIED_YES_LEAD = /^\s*(?:yes|yeah|yep|yup|ya|sure|ok(?:ay)?|right|correct|sounds good|post it|go ahead)\b/i;
const POSTING_REPLY_QUALIFIER = /\?|\b(?:but|except|though|tho|although|however|actually|instead|other than|apart from|besides|minus|change|make it|more like|meant|drop|remove|without|almost|mostly|nearly|maybe|mayb|perhaps|possibly|probably|prob|might|idk|dunno|unsure|uncertain|kinda|kind of|sort of|i guess|guess so|i think(?:\s+so)?|think so|i suppose|suppose so|let me (?:check|see|think)|if|unless|wait|hold on)\b/i;

/** The first stated yearly pay range, in thousands of dollars. A bare "2-3" is not pay: one end needs "$" or "k". */
function payRange(text: string): [number, number] | undefined {
  const hits = [...text.matchAll(PAY_RANGE), ...text.matchAll(PAY_BETWEEN)].sort((a, b) => a.index - b.index);
  for (const hit of hits) {
    const amounts = [hit[1]!, hit[2]!];
    if (!amounts.some(amount => /[$k]/i.test(amount))) continue;
    if (NON_YEARLY_PAY_LEAD.test(text.slice(0, hit.index)) || NON_YEARLY_PAY_TAIL.test(text.slice(hit.index + hit[0].length))) continue;
    const sharedK = amounts.some(amount => /k$/i.test(amount.trim()));
    const values = amounts.map(amount => Number(amount.replace(/[$,\sk]/gi, "")));
    const fullDollarHigh = values[1]! >= 10_000 && !/[+/−-]$/.test(text.slice(0, hit.index));
    const [low, high] = amounts.map((amount, index) => {
      const value = values[index]!;
      const inferred = sharedK || (index === 0 && fullDollarHigh);
      return /k$/i.test(amount.trim()) || (inferred && value < 1000 && !amount.includes(",")) ? value : value / 1000;
    }) as [number, number];
    // spec/postingPolicy.md, "The low end of the pay range comes first"
    if (payRangeAllowed(low, high)) return [low, high];
  }
  return undefined;
}

const CORE_AREAS = Object.values(CITIES).flatMap(c => [
  c.name.toLowerCase(),
  ...c.neighborhoods.flatMap(n => [n.name.toLowerCase(), ...n.aliases.map(a => a.toLowerCase())]),
]);
const AREAS = [...new Set([...BOROUGHS, ...NEIGHBORHOODS.map(n => n.name.toLowerCase()), ...CORE_AREAS])]
  .filter(a => a.length >= 3)
  .sort((a, b) => b.length - a.length);
const AREA_IDS = new Set(AREAS.map(slug));
const AREA_TEXT = new RegExp(`\\b(?:${AREAS.map(area => area.split(/[^a-z0-9']+/).filter(Boolean).join("[\\s_-]+")).join("|")})\\b`, "gi");

const START_POSTING = /^\s*(?:please\s*,?\s+)?(?:(?:we(?:'| a)?re|i(?:'| a)?m|we are|i am|now)\s+hiring\b(?![^.!?\n]*\?)|(?:i|we)\s+(?:want|need|'d like|would like|am looking|are looking|'m looking|'re looking)\s+to\s+hire\b(?![^.!?\n]*\?)|(?:(?:i|we)\s+(?:want|need|would\s+like)|(?:i|we)'d\s+like)\s+to\s+create\s+(?:a\s+)?(?:new\s+)?job\b(?![^.!?\n]*\?)|looking\s+to\s+hire\b(?![^.!?\n]*\?)|hiring\s*:(?![^.!?\n]*\?)|(?:post(?:ing)?|create)\s+(?:a\s+)?(?:new\s+)?job\b(?![^.!?\n]*\?)|new\s+job\s+post(?![^.!?\n]*\?)|job\s+post(?:ing)?\s*:(?![^.!?\n]*\?))/i;
const UPDATE_POSTING = /^\s*(?:please\s*,?\s+)?(?:update|change|edit)\s+(?:(?:the\s+)?(?:pay|salary|openings?|mode|details?)\s+(?:on|for)\s+)?(?:my|our|the)\s+(?!minds?\b|subject\b|opinion\b|stance\b)(.*?)\b(job(?:\s+post(?:ing)?)?|posting|post|role)\b(?!-(?=\S))(?=\s*(?:[:;,.!?—–-]|$|[0-9]|to\b)|'s\b)/i;
const CLOSE_POSTING = /^\s*(?:please\s*,?\s+)?(?:close|take\s+down|remove|cancel|delete)\s+(?:my|our|the)\s+(.*?)\b(?:job(?:\s+post(?:ing)?)?|posting|post|role)\b(?=\s*(?:[:;,.!]|$|\b(?:please|thanks|thank\s+you)\b\s*[.!]*\s*$))/i;
const FILLED_POSTING = /^\s*(?:(?:i|we)\s+)?(?:filled|hired\s+(?:someone\s+)?for)\s+(?:(?:the|our|my)\s+([^!?.]+)|it\s*[.!]?\s*$)/i;
const commandText = (body: string) => body.replace(/[‘’]/g, "'");
const UPDATE_POSTING_FIELD = /^\s*(?:please\s*,?\s+)?(?:update|change|edit)\s+(?:the\s+)?(?:pay|salary|openings?|mode|details?)\s+(?:on|for)\s+/i;

const UPDATE_REFUSAL = /\bnever\s*mind\b|\b(?:don'?t|do\s+not|never)(?:\s+(?:update|edit|change|do)\s+(?:it\b|that\b|this\b|(?:my|our|the)\s+[^,.!?;]*\b(?:post(?:ing)?|job|role)\b)|(?:\s+(?:update|edit|change))?(?:\s+yet)?(?:[,\s]+(?:please|thanks|thank\s+you))?\s*[.!?]*\s*$)/i;

const UPDATE_QUESTION = /^[^.!?\n]*\?|\?\s*$/;

function dropsUpdate(t: string, draft: PostingDraft): boolean {
  return !draft.close && (draft.revision !== undefined || !!draft.chooseUpdate)
    && (UPDATE_REFUSAL.test(t) || (UPDATE_POSTING.test(t) && UPDATE_QUESTION.test(t)));
}

function updatePosting(t: string): RegExpExecArray | undefined {
  if (UPDATE_QUESTION.test(t)) return undefined;
  const update = UPDATE_POSTING.exec(t) ?? undefined;
  if (!update || UPDATE_REFUSAL.test(t)) return undefined;
  if (/^\s*(?:please\s*,?\s+)?update\b/i.test(t) || UPDATE_POSTING_FIELD.test(t)) return update;
  const noun = update[2]!.toLowerCase();
  const hasTitle = !!update[1]!.trim();
  if (noun === "posting" || /^job\s+post/i.test(noun)) return hasTitle || /\S/.test(t.slice(update[0].length)) ? update : undefined;
  if (!hasTitle) return undefined;
  const parsed = parsePosting(t.slice(update[0].length));
  const hasJobField = parsed.payMin !== undefined || parsed.payMax !== undefined || parsed.openings !== undefined
    || parsed.mode !== undefined || parsed.area !== undefined || parsed.must !== undefined || parsed.nice !== undefined
    || parsed.sponsors !== undefined || parsed.jobType !== undefined || parsed.timezone !== undefined;
  return hasJobField ? update : undefined;
}

const CLOSE_REFUSAL =
  /\b(?:don'?t|do\s+not|never)(?:\s+(?:close|take\s+down|remove|cancel|delete)\b|(?:\s+do(?:\s+(?:it|that|this))?)?(?:[,\s]+(?:please|thanks|thank\s+you))?\s*[.!?]*\s*$)|\bnever\s*mind\b|\bkeep\s+(?:it|this|that|the\s+post)\s+open\b/i;

function closePosting(t: string): RegExpExecArray | undefined {
  const close = CLOSE_POSTING.exec(t);
  if (!close || CLOSE_REFUSAL.test(t)) return undefined;
  return close;
}

function filledPosting(t: string): RegExpExecArray | undefined {
  const filled = FILLED_POSTING.exec(t);
  if (!filled) return undefined;
  if (CLOSE_REFUSAL.test(t) || /\?\s*$/.test(t.trim())
    || /\b(?:last year|years? ago|months ago|last month)\b/i.test(t)) return undefined;
  return filled;
}

const BARE_HIRING = new RegExp(String.raw`^\s*hiring\s+(?:an?\s+|(?:${SPELLED_COUNT}|${MULTIPLIER_COUNT}|\d+)\s+)?[a-z]`, "i");

function isBareHiringPost(raw: string): boolean {
  const t = raw.replace(/\b(sr|jr)\.(?=\s+[a-z])/gi, "$1");
  if (!BARE_HIRING.test(t) || /\?\s*$/.test(t.trim()) || /\bhiring\s+freezes?\b/i.test(t)) return false;
  const d = parsePosting(t);
  if (!d.title || /\b(?:is|was|are|were)\b/.test(d.title) || d.payMin === undefined || d.payMax === undefined) return false;
  const titleAt = t.toLowerCase().indexOf(d.title);
  const afterTitle = titleAt >= 0 ? t.slice(titleAt + d.title.length) : "";
  return /^\s*(?:(?:role|position|job)\b\s*)?(?:[,:;—–-]|\$|x\s?\d|\b(?:in|at|for|with|between(?=\s+[$\d])|remote|wfh|hybrid|on-?site|in[- ]office)\b)/i.test(normalizeWorkMode(afterTitle).replace(REFUSED_MODE, ","));
}

/** A text that starts, updates or closes a job post (a posting command). */
export function isPostingCommand(body: string): boolean {
  const t = commandText(body);
  return START_POSTING.test(t) || isBareHiringPost(t) || updatePosting(t) !== undefined || closePosting(t) !== undefined || filledPosting(t) !== undefined;
}

// The location immediately named for a work mode takes priority over unrelated places.
const POSTING_SITE = /\b(?:hybrid|on-?site)\s+(?:in|at|near)\s+([^,.;!?]+)|\b(?:job (?:site|location)|worksite|neighborhood)\s*[:=]\s*([^,.;!?]+)/i;
const SITE_CLAUSE_END = /\b(?:but|where|between(?=\s+[$\d])|paying|must have|nice to have|and (?:i|we|you|must))\b|\$/i;
const exactPostingArea = (value: string) => AREAS.find(area => area === value.trim().toLowerCase());

export function readOpeningCount(text: string): number {
  const dozen = /\bdozen$/i.test(text);
  if (dozen && /^half\b/i.test(text)) return 6;
  if (dozen && /^(?:a\s+)?couple\b/i.test(text)) return 24;
  const extraHalf = dozen && /\band\s+a\s+half\s+dozen$/i.test(text);
  const quantity = (dozen ? text.replace(/(?:\s+and\s+a\s+half)?[-\s]*dozen$/i, "") || "1" : text).replace(/(\d)\s*[x×]$/i, "$1");
  const words = quantity.toLowerCase().split(/[-\s]+/).filter(word => word !== "and");
  const numeric = /^\d{1,3}(?:,\d{3})+$/.test(quantity) ? quantity.replaceAll(",", "") : quantity;
  const count = words.every(word => WORDS[word] !== undefined || word === "hundred")
    ? words.reduce((sum, word) => word === "hundred" ? sum * 100 : sum + WORDS[word]!, 0)
    : Number(numeric);
  const openings = dozen ? count * 12 + (extraHalf ? 6 : 0) : count;
  return Number.isSafeInteger(openings) && openings > 0 ? openings : 0;
}

/** Read job-post fields from one text (rules only). Fields not in the text stay undefined. */
export function parsePosting(body: string): PostingDraft {
  const t = normalizeWorkMode(commandText(body).replace(/\s+/g, " ").trim()).replace(/\b(sr|jr)\.(?=\s+[a-z])/gi, "$1");
  const d: PostingDraft = {};
  const counted = TITLE_OPENING_COUNT.exec(t);
  const titleText = counted ? `${t.slice(0, counted.index)}hiring ${t.slice(counted.index + counted[0].length)}` : t;
  const title = /\b(?:hiring|hire|job(?: post(?:ing)?)?|post(?:ing)?(?: a)?(?: new)? job(?: for)?|role|title)\b\s*(?:for\b|:|is\b|-)?\s*(?:an?\s+|the\s+)?([a-z][a-z0-9 /&+.-]{1,48}?)(?=\s*(?:[,.;:(—–]|$)|\s+(?:(?:in|at|for|with|between(?=\s+[$\d])|paying|pay|remote|hybrid|on-?site|in-office|work(?:ing)?[- ]from[- ]home|wfh)\b|x\s?\d|\$|\d))/i.exec(titleText.replace(REFUSED_MODE, ","));
  if (title) {
    const raw = title[1]!.trim().replace(/\s+(?:role|position|job)$/i, "");
    if (!/^(?:a|an|the|job|post|posting|new|for|my|our)$/i.test(raw) && raw.length >= 2) d.title = raw.toLowerCase();
  }
  const counts = t.replace(REFUSED_OPENINGS, " ");
  const labeled = [...counts.matchAll(new RegExp(LABELED_OPENING_COUNT.source, "gi"))].find(hit => {
    const before = counts.slice(0, hit.index);
    return !(/^people$/i.test(hit[2]!) && AUDIENCE_PEOPLE.test(before) && !SEEKING_PEOPLE.test(before));
  });
  const open = labeled ?? MULTIPLIED_OPENING_COUNT.exec(counts) ?? counted;
  if (open?.[1]) d.openings = readOpeningCount(open[1]);
  const pay = payRange(t);
  if (pay) [d.payMin, d.payMax] = pay;
  // A refused work mode ("not remote") is removed before the mode is read.
  const modeText = t.replace(REFUSED_MODE, " ").replace(REFUSED_WFH, " ");
  const mode = readWorkMode(modeText, REFUSED_REMOTE.test(t) && !refusesDraftMode(t, { mode: "onsite" }));
  if (mode) d.mode = mode;
  const lower = ` ${t.toLowerCase().replace(/[^a-z0-9' -]+/g, " ")} `;
  const site = POSTING_SITE.exec(modeText);
  if (site) {
    const rawSite = (site[1] ?? site[2]!).split(SITE_CLAUSE_END, 1)[0]!;
    const area = exactPostingArea(rawSite);
    // Keep an unreadable correction distinct from an omitted field when merging a stored draft.
    d.area = area ? slug(area) : "";
    if (area) {
      const resolved = resolveCity(area);
      if (resolved && isCity(resolved)) d.city = resolved;
    }
  } else {
    const area = AREAS.flatMap(a => {
      const hits: { a: string; at: number }[] = [];
      for (let at = lower.indexOf(` ${a} `); at >= 0; at = lower.indexOf(` ${a} `, at + 1)) {
        if (!/\b(?:not|no|never)(?:\s+(?:in|at|near))?\s*$/.test(lower.slice(0, at + 1))) hits.push({ a, at });
      }
      return hits;
    }).sort((x, y) => x.at - y.at || y.a.length - x.a.length)[0]?.a;
    if (area) {
      d.area = slug(area);
      const resolved = resolveCity(area);
      if (resolved && isCity(resolved)) d.city = resolved;
    } else {
      const resolved = resolveCity(t);
      if (resolved && isCity(resolved)) d.city = resolved;
    }
  }
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:omnikin\ voucher\ benefit|omnikin\ voucher\ benefit\ program|omnikin\ voucher\ provided\ benefit|omnikin\ voucher\ allowance\ benefit|omnikin\ voucher\ stipend\ benefit|omnikin\ voucher\ coverage\ benefit|omnikin\ voucher\ perk\ benefit\ program|omnikin\ voucher\ access\ benefit\ program|omnikin\ voucher\ benefit\ provided|employee\ omnikin\ voucher\ benefit|omnikin\ voucher\ benefit\ program\ provided|omnikin\ voucher\ benefits|omnikin\ voucher\ benefit\ included|omnikin\ voucher\ benefit\ package|includes\ omnikin\ voucher\ benefit|free\ omnikin\ voucher\ benefit|omnikin\ voucher\ benefit\-program|omnikin\-voucher\ benefit\-program|omnikin\ voucher\ benefit\ plan|omnikin\ voucher\ benefit\ offered|omnikin\ voucher\ benefits\ program|omnikin\ voucher\-benefit|omnikin\-voucher\ benefit|omnikin\-voucher\-benefit|omnikin\ voucher\-benefit\ program|omnikin\ voucher\ benefits\ package|employee\ omnikin\ voucher\ benefits|omnikin\ voucher\ benefits\ included|omnikin\-voucher\ benefits|omnikin\ voucher\ benefits\ plan|omnikin\ voucher\ benefits\ offered|includes\ omnikin\ voucher\ benefits|free\ omnikin\ voucher\ benefits|a\ omnikin\ voucher\ benefit|the\ omnikin\ voucher\ benefit|\(omnikin\ voucher\ benefit\)|omnikin\ voucher\ benefit\?|omnikin\ voucher\ benefit:|omnikin–voucher\ benefit|a\ omnikin\ voucher\ benefits|the\ omnikin\ voucher\ benefits|free\ omnikin\ voucher\ benefits\ program|includes\ omnikin\ voucher\ benefit\ program|free\ omnikin\ voucher\ benefit\ program|omnikin\ voucher\ benefit\ available|omnikin\ voucher\ benefits\ available|our\ omnikin\ voucher\ benefit|with\ omnikin\ voucher\ benefit|omnikin\ voucher–benefit|omnikin\ voucher\ benefit\ for\ employees|omnikin\ voucher\ benefits\ for\ employees|omnikin\ voucher\ benefit\ for\ staff|omnikin\ voucher\ benefits\ for\ staff|omnikin\ voucher\ benefit\ for\ all\ staff|omnikin\ voucher\ benefits\ for\ all\ staff|omnikin—voucher\ benefit|omnikin\ voucher—benefit|omnikin—voucher\ benefits|omnikin\ voucher—benefits|omnikin–voucher\ benefits|omnikin\ voucher–benefits|omnikin\ voucher\-benefits|omnikin\-voucher\-benefits|omnikin\ voucher\-benefits\ program|omnikin\-voucher\ benefits\ program|omnikin\ voucher\ benefit\ for\ all\ employees|omnikin\ voucher\ benefits\ for\ all\ employees|omnikin\-voucher\ benefit\ program|omnikin\-voucher\ benefit\ plan|omnikin\-voucher\ benefits\ plan|omnikin\ voucher\ benefit\ programs|omnikin\ voucher\ benefits\ programs|omnikin\ voucher\ benefits\-program|omnikin–voucher\ benefit\ program|omnikin—voucher\ benefit\ program|a\ omnikin\ voucher\ benefit\ program|the\ omnikin\ voucher\ benefit\ program|a\ omnikin\ voucher\ benefits\ program|omnikin–voucher–benefit|omnikin–voucher–benefits|omnikin—voucher—benefit|omnikin\ voucher\ benefit\ for\ team|omnikin\ voucher\ benefits\ for\ team|omnikin\ voucher\ benefit\ for\ the\ team|omnikin\ voucher\ benefits\ for\ the\ team|including\ omnikin\ voucher\ benefit|including\ omnikin\ voucher\ benefits|includes\ a\ omnikin\ voucher\ benefit|includes\ the\ omnikin\ voucher\ benefit|including\ a\ omnikin\ voucher\ benefit|including\ the\ omnikin\ voucher\ benefit|your\ omnikin\ voucher\ benefit|omnikin\ voucher\ benefit\ packages|omnikin\ voucher\ benefit\ plans|omnikin\ voucher\ benefits\ packages|omnikin\ voucher\ benefits\ plans|omnikin\ voucher\ benefit\ for\ everyone|omnikin\ voucher\ benefits\ for\ everyone|omnikin\ voucher\ benefit\ for\ members|omnikin\ voucher\ benefit\ for\ workers|omnikin—voucher—benefits|omnikin\ voucher\ benefit\ for\ team\ members|omnikin\ voucher\ benefit\ for\ colleagues|omnikin\ voucher\ benefits\ for\ colleagues|omnikin\ voucher\ benefit\ for\ teammates|omnikin\ voucher\ benefits\ for\ teammates|omnikin\ voucher\ benefits\ for\ workers|omnikin\ voucher\ benefit\ for\ all\ workers|omnikin\ voucher\ benefit\ for\ personnel|omnikin\ voucher\ benefits\ for\ personnel|omnikin\ voucher\ benefits\ for\ all\ workers|omnikin\ voucher\ benefits\ for\ all\ members|omnikin\ voucher\ benefit\ for\ all\ members|omnikin\ voucher\ benefit\ program\ for\ employees|omnikin\ voucher\ benefits\ program\ for\ employees|omnikin\ voucher\ benefit\ plan\ for\ staff|omnikin\ voucher\ benefits\ plan\ for\ staff|omnikin\ voucher\ benefit\ program\ for\ staff|omnikin\ voucher\ benefit\ plan\ for\ employees|omnikin\ voucher\ benefits\ program\ for\ staff|omnikin\ voucher\ benefits\ plan\ for\ employees|omnikin\ voucher\ benefit\ for\ our\ staff|omnikin\ voucher\ benefits\ for\ our\ staff|omnikin\ voucher\ benefit\ for\ our\ team|omnikin\ voucher\ benefits\ for\ our\ team|omnikin\ voucher\ benefit\ for\ our\ employees|employee\ omnikin\ voucher\ benefit\ program|employee\ omnikin\ voucher\ benefits\ program|employee\ omnikin\ voucher\ benefit\ plan|employees\ omnikin\ voucher\ benefit\ program|staff\ omnikin\ voucher\ benefit\ program|monthly\ omnikin\ voucher\ benefit|monthly\ omnikin\ voucher\ benefits|monthly\ omnikin\ voucher\ benefit\ program|monthly\ omnikin\ voucher\ benefits\ program|monthly\ omnikin\ voucher\ benefit\ plan|monthly\ omnikin\ voucher\ benefits\ plan|free\ omnikin\ voucher\ benefit\ plan|free\ omnikin\ voucher\ benefits\ plan|omnikin\ voucher\ benefit\ plan\ provided|omnikin\ voucher\ benefits\ plan\ provided|omnikin\ voucher\ benefit\ package\ provided|our\ omnikin\ voucher\ benefits|omnikin\-voucher\ benefit\ for\ staff|omnikin\-voucher\ benefits\ for\ staff|omnikin\-voucher\ benefit\ for\ employees|omnikin\-voucher\ benefit\ for\ team|omnikin\-voucher\ benefit\ for\ all\ employees|omnikin\-voucher\ benefit\ for\ all\ staff|omnikin\ voucher\ benefit\ for\ contractors|omnikin\ voucher\ benefits\ for\ contractors|omnikin\ voucher\ benefit\ scheme|omnikin\ voucher\ benefits\ scheme|a\ omnikin\-voucher\-benefit|a\ omnikin\-voucher\ benefit|a\ omnikin\ voucher\-benefit|the\ omnikin\-voucher\-benefit|the\ omnikin\-voucher\ benefits|the\ omnikin\ voucher\-benefits|the\ omnikin\-voucher\-benefits|omnikin\-voucher\ benefits\ programs|omnikin\-voucher\-benefits\ programs|omnikin\ voucher\-benefits\ programs|annual\ omnikin\ voucher\ benefit|annual\ omnikin\ voucher\ benefits|annual\ omnikin\ voucher\ benefit\ program|annual\ omnikin\ voucher\ benefit\ plan|omnikin\ voucher\ benefit\ for\ interns|omnikin\ voucher\ benefits\ for\ interns|omnikin\ voucher\ benefit\ program\ for\ interns|generous\ omnikin\ voucher\ benefit|generous\ omnikin\ voucher\ benefits|omnikin\ voucher\ benefit\ for\ you|omnikin\ voucher\ benefits\ for\ you|with\ a\ omnikin\ voucher\ benefit|with\ a\ omnikin\ voucher\ benefits|omnikin\ voucher\ benefit\ program\ for\ team|omnikin\ voucher\ benefits\ program\ for\ team|omnikin\ voucher\ benefit\ plan\ for\ team|omnikin\ voucher\ benefits\ plan\ for\ team|omnikin\ voucher\ benefit\ program\ for\ the\ team|omnikin\ voucher\ benefit\ plan\ for\ the\ team|omnikin\ voucher\ benefit\ program\ for\ our\ team|omnikin\ voucher\ benefit\ plan\ for\ our\ team|omnikin\ voucher\ benefit\ package\ for\ team|omnikin\ voucher\ benefits\ package\ for\ team|omnikin\ voucher\ benefit\ programs\ for\ team|omnikin\ voucher\ benefit\ plans\ for\ team|omnikin\ voucher\ benefit\ for\ new\ hires|omnikin\ voucher\ benefits\ for\ new\ hires|omnikin\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ omnikin\ voucher\ benefit|quarterly\ omnikin\ voucher\ benefits|quarterly\ omnikin\ voucher\ benefit\ program|quarterly\ omnikin\ voucher\ benefit\ plan|omnikin\ vouchers\ benefit|omnikin\ vouchers\ benefits|omnikin\ voucher\ benefit\ monthly|omnikin\ voucher\ benefits\ monthly|wellness\ omnikin\ voucher\ benefit|omnikin\ voucher\ benefit\.\.\.|omnikin\ voucher\ benefit\ program\ for\ all\ employees|omnikin\ voucher\ benefit\ plan\ for\ all\ staff|omnikin\ voucher\ benefit\ package\ for\ employees|omnikin\ voucher\ benefit\ program\ for\ contractors|omnikin\ voucher\ benefit\ scheme\ for\ employees|omnikin\ voucher\ benefit\ for\ all\ team\ members|omnikin\ voucher\ benefit\ available\ for\ employees|omnikin\ voucher\ benefit\ included\ for\ staff|omnikin\ voucher\ benefit\ stipend|omnikin\ voucher\ benefit\ of\ \$100|omnikin\ voucher\ benefits\ program\ for\ all\ employees|omnikin\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ omnikin\ voucher\ benefit|free\ monthly\ omnikin\ voucher\ benefits|monthly\ free\ omnikin\ voucher\ benefit|free\ weekly\ omnikin\ voucher\ benefit|free\ annual\ omnikin\ voucher\ benefit|free\ quarterly\ omnikin\ voucher\ benefit|weekly\ omnikin\ voucher\ benefit|weekly\ omnikin\ voucher\ benefits|daily\ omnikin\ voucher\ benefit|daily\ omnikin\ voucher\ benefits|generous\ omnikin\ voucher\ benefit\ program|generous\ omnikin\ voucher\ benefits\ program|generous\ omnikin\ voucher\ benefit\ plan|generous\ omnikin\ voucher\ benefit\ package|monthly\ omnikin\ voucher\ benefit\ package|monthly\ omnikin\ voucher\ benefits\ package|annual\ omnikin\ voucher\ benefit\ package|quarterly\ omnikin\ voucher\ benefit\ package|weekly\ omnikin\ voucher\ benefit\ package|monthly\ omnikin\ voucher\ stipend\ benefit|omnikin\ voucher\ benefit\ entitlement|omnikin\ voucher\ benefits\ entitlement|omnikin\ voucher\ benefit\ offer|omnikin\ voucher\ benefits\ offer|omnikin\ voucher\ benefit\ perk|omnikin\ voucher\ benefits\ perk|omnikin\ voucher\ benefit\ available\ for\ staff|omnikin\ voucher\ benefit\ \(included\)|omnikin\ voucher\ benefits\ \(included\)|free\ omnikin\ voucher\ benefit\ for\ staff|free\ omnikin\ voucher\ benefits\ for\ staff|free\ omnikin\ voucher\ benefit\ for\ employees|free\ omnikin\ voucher\ benefits\ for\ employees|free\ omnikin\ voucher\ benefit\ for\ team|free\ omnikin\ voucher\ benefit\ for\ all\ staff|free\ omnikin\ voucher\ benefit\ for\ our\ staff|free\ omnikin\ voucher\ benefit\ for\ our\ team|our\ omnikin\ voucher\ benefit\ program|our\ omnikin\ voucher\ benefits\ program|our\ omnikin\ voucher\ benefit\ plan|our\ omnikin\ voucher\ benefits\ plan|our\ omnikin\ voucher\ benefit\ package|our\ omnikin\ voucher\ benefits\ package|your\ omnikin\ voucher\ benefit\ program|your\ omnikin\ voucher\ benefit\ plan|omnikin\ voucher\ benefit\ for\ remote\ staff|omnikin\ voucher\ benefits\ for\ remote\ staff|omnikin\ voucher\ benefit\ for\ remote\ employees|omnikin\ voucher\ benefits\ for\ remote\ employees|omnikin\ voucher\ benefit\ for\ remote\ team|omnikin\ voucher\ benefit\ for\ remote\ workers|omnikin\ voucher\ benefit\ for\ remote\ team\ members|remote\ omnikin\ voucher\ benefit|remote\ omnikin\ voucher\ benefits|remote\ omnikin\ voucher\ benefit\ program|omnikin\ voucher\ benefit\ for\ hybrid\ staff|omnikin\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ omnikin\ voucher\ benefit|omnikin\ voucher\ benefit\ for\ on\-site\ staff|staff\ omnikin\ voucher\ benefit|staff\ omnikin\ voucher\ benefits|omnikin\ voucher\ benefit\ schemes|omnikin\ voucher\ benefits\ schemes|omnikin\ voucher\ benefit\ of\ \$50|omnikin\ voucher\ benefits\ of\ \$50|omnikin\ voucher\ benefit\ of\ \$25|omnikin\ voucher\ benefit\ of\ \$200|monthly\ free\ omnikin\ voucher\ benefits|free\ monthly\ omnikin\ voucher\ benefit\ program|with\ omnikin\ voucher\ benefits|with\ the\ omnikin\ voucher\ benefit|with\ the\ omnikin\ voucher\ benefits|our\ omnikin\ voucher\ benefit\ for\ staff|our\ omnikin\ voucher\ benefits\ for\ staff|our\ omnikin\ voucher\ benefit\ for\ employees|our\ omnikin\ voucher\ benefit\ for\ team|your\ omnikin\ voucher\ benefit\ for\ staff|omnikin\ voucher\ benefits\ provided|omnikin\ voucher\ benefit\ provided\ for\ staff|weekly\ omnikin\ voucher\ benefit\ program|weekly\ omnikin\ voucher\ benefits\ program|weekly\ omnikin\ voucher\ benefit\ plan|daily\ omnikin\ voucher\ benefit\ program|omnikin\ voucher\ benefit\ for\ part\-timers|omnikin\ voucher\ benefits\ for\ part\-timers|omnikin\ voucher\ benefit\ for\ part\-time\ staff|omnikin\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ omnikin\ voucher\ benefit|complimentary\ omnikin\ voucher\ benefits|omnikin\ voucher\ benefit\ for\ vendors|omnikin\ voucher\ benefits\ for\ vendors|omnikin\ voucher\ benefit\ onsite|omnikin\ voucher\ benefits\ onsite|omnikin\ voucher\ benefit\ on\-site|omnikin\ voucher\ benefit\ for\ seasonal\ staff|omnikin\ voucher\ benefits\ for\ seasonal\ staff|omnikin\ voucher\ benefit\ for\ temporary\ staff|omnikin\ voucher\ benefits\ for\ temporary\ staff|omnikin\ voucher\ benefit\ for\ contract\ staff|omnikin\ voucher\ benefits\ for\ contract\ staff|omnikin\ voucher\ benefits\ for\ on\-site\ staff|omnikin\ voucher\ benefits\ for\ on\-site\ employees|omnikin\ voucher\ benefits\ for\ hybrid\ staff|omnikin\ voucher\ benefits\ for\ hybrid\ employees|omnikin\ voucher\ benefit\ for\ hybrid\ team|omnikin\ voucher\ benefits\ for\ hybrid\ team|omnikin\ voucher\ benefits\ for\ remote\ workers|omnikin\ voucher\ benefit\ for\ on\-site\ team|omnikin\ voucher\ benefits\ for\ on\-site\ team|omnikin\ voucher\ benefit\ for\ on\-site\ workers|omnikin\ voucher\ benefits\ for\ on\-site\ workers|omnikin\ voucher\ benefit\ included\ for\ everyone|omnikin\ voucher\ benefits\ included\ for\ everyone|omnikin\ voucher\ benefit\ \(free\)|omnikin\ voucher\ benefits\ \(free\)|omnikin\ voucher\ benefit\ for\ seasonal\ employees|omnikin\ voucher\ benefit\ for\ temporary\ employees|seasonal\ omnikin\ voucher\ benefit|temporary\ omnikin\ voucher\ benefit|omnikin\ voucher\ benefit\ for\ seasonal\ workers|omnikin\ voucher\ benefits\ for\ seasonal\ workers|omnikin\ voucher\ benefit\ for\ contract\ workers|omnikin\ voucher\ benefits\ for\ contract\ workers|omnikin\ voucher\ benefit\ for\ hybrid\ workers|omnikin\ voucher\ benefits\ for\ hybrid\ workers|omnikin\ voucher\ benefit\ options|omnikin\ voucher\ benefits\ options|omnikin\ voucher\ benefit\ option|omnikin\ voucher\ benefit\ for\ volunteers|omnikin\ voucher\ benefits\ for\ volunteers|omnikin\ voucher\ benefits\?|omnikin\ voucher\ benefits:|omnikin\ voucher\ benefits\.|omnikin\ voucher\ benefits!|omnikin\ voucher\ benefits\)|omnikin\ voucher\ benefit\ included\ for\ all|employees\ omnikin\ voucher\ benefit|employees\ omnikin\ voucher\ benefits|a\ omnikin\ voucher\ benefit\ for\ employees|a\ omnikin\ voucher\ benefit\ for\ staff|the\ omnikin\ voucher\ benefit\ for\ employees|the\ omnikin\ voucher\ benefit\ for\ staff|omnikin\ voucher\ benefit\ for\ the\ whole\ team|omnikin\ voucher\ benefits\ for\ the\ whole\ team|omnikin\ voucher\ benefit\ for\ everybody|omnikin\ voucher\ benefits\ for\ everybody|paid\ omnikin\ voucher\ benefit|paid\ omnikin\ voucher\ benefits|omnikin\ voucher\ benefit\ reimbursement|omnikin\ voucher\ benefits\ reimbursement|omnikin\ voucher\ benefit\ for\ new\ staff|omnikin\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ omnikin\ voucher\ benefit|includes\ generous\ omnikin\ voucher\ benefit|omnikin\ voucher\ benefit\ for\ new\ employees|omnikin\ voucher\ benefits\ for\ new\ employees|omnikin\ voucher\ benefit\ for\ all|omnikin\ voucher\ benefits\ for\ all|omnikin\ voucher\ benefit\ for\ the\ staff|omnikin\ voucher\ benefits\ for\ the\ staff|omnikin\ voucher\ benefit\ for\ the\ employees|omnikin\ voucher\ benefits\ for\ the\ employees|omnikin\ voucher\ benefit\ for\ people|omnikin\ voucher\ benefits\ for\ people|omnikin\ voucher\ benefit\ for\ the\ office|omnikin\ voucher\ benefits\ for\ the\ office|offers\ omnikin\ voucher\ benefit|offers\ omnikin\ voucher\ benefits|omnikin\ voucher\ benefit\ at\ no\ cost|omnikin\ voucher\ benefits\ at\ no\ cost|omnikin\ voucher\ benefit\ annually|omnikin\ voucher\ benefits\ annually|omnikin\ voucher\ benefit\ yearly|omnikin\ voucher\ benefits\ yearly|omnikin\ voucher\ benefit\ for\ staff\ members|omnikin\ voucher\ benefits\ for\ staff\ members|omnikin\ voucher\ benefit\ of\ \$75|omnikin\ voucher\ benefit\ of\ \$150|omnikin\ voucher\ benefit\ of\ \$1000|yearly\ omnikin\ voucher\ benefit|yearly\ omnikin\ voucher\ benefits|we\ offer\ a\ omnikin\ voucher\ benefit|we\ offer\ omnikin\ voucher\ benefit|omnikin\ voucher\ benefit\ applies|omnikin\ voucher\ benefits\ apply|omnikin\ voucher\ benefit\ eligibility|omnikin\ voucher\ benefits\ eligibility|omnikin\ voucher\ benefit\ for\ freelancers|omnikin\ voucher\ benefits\ for\ freelancers|omnikin\ voucher\ benefit\ for\ gig\ workers|omnikin\ voucher\ benefit\ for\ shift\ workers|omnikin\ voucher\ benefit\ for\ night\ staff|omnikin\ voucher\ benefit\ for\ weekend\ staff|omnikin\ voucher\ benefit\ for\ hourly\ staff|omnikin\ voucher\ benefit\ for\ managers|omnikin\ voucher\ benefit\ for\ directors|omnikin\ voucher\ benefit\ for\ drivers|omnikin\ voucher\ benefit\ for\ nurses|omnikin\ voucher\ benefit\ for\ trainees|omnikin\ voucher\ benefit\ for\ part\-time\ workers|omnikin\ voucher\ benefits\ for\ part\-time\ workers|omnikin\ voucher\ benefit\ for\ full\-time\ workers|omnikin\ voucher\ benefits\ for\ full\-time\ workers|omnikin\ voucher\ benefit\ for\ our\ contractors|omnikin\ voucher\ benefits\ for\ our\ contractors|omnikin\ voucher\ benefit\ of\ \$250|omnikin\ voucher\ benefit\ of\ \$300|omnikin\ voucher\ benefit\ worth\ \$100|omnikin\ voucher\ benefit\ worth\ \$500|omnikin\ voucher\ benefit\ up\ to\ \$100|omnikin\ voucher\ benefits\ up\ to\ \$100|omnikin\ voucher\ benefit\ \(monthly\)|omnikin\ voucher\ benefits\ \(monthly\)|omnikin\ voucher\ benefit\ \(remote\)|omnikin\ voucher\ benefit\ \(for\ employees\)|omnikin\ voucher\ benefit\ subsidy|omnikin\ voucher\ benefit\ discount|omnikin\ voucher\ benefit\ voucher|subsidized\ omnikin\ voucher\ benefit|subsidized\ omnikin\ voucher\ benefits|company\ omnikin\ voucher\ benefit|company\ omnikin\ voucher\ benefits|omnikin\ voucher\ benefit\ –\ program|omnikin\ voucher\ benefit\ –\ included|omnikin\ voucher\ benefit!!|omnikin\ voucher\ benefits!!|omnikin\ voucher\ benefit!\?|omnikin\ voucher\ benefit\ for\ students|omnikin\ voucher\ benefits\ for\ students|omnikin\ voucher\ benefit\ for\ learners|omnikin\ voucher\ benefits\ for\ learners|omnikin\ voucher\ benefit\ for\ pupils|omnikin\ voucher\ benefit\ for\ teachers|omnikin\ voucher\ benefit\ for\ parents|omnikin\ voucher\ benefit\ for\ graduates|omnikin\ voucher\ benefit\ for\ alumni|omnikin\ voucher\ benefit\ for\ a\ student|student\ omnikin\ voucher\ benefit|student\ omnikin\ voucher\ benefits|omnikin\ voucher\ benefit\ credit|omnikin\ voucher\ benefits\ credit|omnikin\ voucher\ benefit\ credits|omnikin\ voucher\ benefit\ worth\ \$250|omnikin\ voucher\ benefits\ worth\ \$250|omnikin\ voucher\ benefit\ worth\ \$50|omnikin\ voucher\ benefit\ worth\ \$200|omnikin\ voucher\ benefit\ worth\ \$75|omnikin\ voucher\ benefit\ worth\ \$150|omnikin\ voucher\ benefit\ of\ \$500|omnikin\ voucher\ benefits\ of\ \$500|omnikin\ voucher\ benefit\ up\ to\ \$250|omnikin\ voucher\ benefits\ up\ to\ \$250|omnikin\ voucher\ benefit\ allowance|omnikin\ voucher\ benefits\ allowance|omnikin\ voucher\ benefit\ cashback|omnikin\ voucher\ benefit\ rebate|omnikin\ voucher\ benefit\ refund|omnikin\ voucher\ benefit\-programs|omnikin\ voucher\ benefits\-programs|omnikin\ voucher\ benefit\-plans|omnikin\ voucher\ benefit\-packages|omnikin\ voucher\ benefit–program|omnikin\ voucher\ benefit–programs|omnikin\ voucher\ benefit–plan|omnikin\ voucher\ benefit–plans|omnikin\ voucher\ benefit–package|omnikin\ voucher\ benefit–packages|omnikin\ voucher\ benefits–program|omnikin\ voucher\ benefits–programs|omnikin\ voucher\ benefit—program|omnikin\ voucher\ benefit—programs|omnikin\ voucher\ benefit—plan|omnikin\ voucher\ benefit—package|omnikin\ voucher\ benefit\ \(staff\)|omnikin\ voucher\ benefits\ \(staff\)|omnikin\ voucher\ benefit\ \(employees\)|omnikin\ voucher\ benefit\ \(team\)|omnikin\ voucher\ benefit\ \(all\ staff\)|omnikin\ voucher\ benefit\ \(everyone\)|omnikin\ voucher\ benefit\ \(for\ staff\)|no\ omnikin\ voucher\ benefit|no\ omnikin\ voucher\ benefits|omnikin\ voucher\ benefit\ policy|omnikin\ voucher\ benefits\ policy|omnikin\ voucher\ benefit\ policies|omnikin\ voucher\ benefits–plan|omnikin\ voucher\ benefits–plans|omnikin\ voucher\ benefits–package|omnikin\ voucher\ benefits–packages|omnikin\ voucher\ benefits—program|omnikin\ voucher\ benefits—programs|omnikin\ voucher\ benefits—plan|omnikin\ voucher\ benefits—plans|omnikin\ voucher\ benefits—package|omnikin\ voucher\ benefits—packages|omnikin\ voucher\ benefit—plans|omnikin\ voucher\ benefit—packages|omnikin\ voucher\ benefit\-perk|omnikin\ voucher\ benefit\-perks|omnikin\ voucher\ benefits\-perk|omnikin\ voucher\ benefit\-scheme|omnikin\ voucher\ benefit\-schemes|omnikin\ voucher\ benefit\-option|omnikin\ voucher\ benefit\-options|omnikin\ voucher\ benefit\-policy|omnikin\ voucher\ benefit\-policies|omnikin\ voucher\ benefit\-entitlement|omnikin\ voucher\ benefit\-reimbursement|omnikin\ voucher\ benefit\-stipend|omnikin\ voucher\ benefit\-allowance|a\ omnikin\ voucher\ benefit\ plan|a\ omnikin\ voucher\ benefit\ plans|a\ omnikin\ voucher\ benefit\ package|a\ omnikin\ voucher\ benefit\ packages|a\ omnikin\ voucher\ benefits\ plan|a\ omnikin\ voucher\ benefits\ package|a\ omnikin\ voucher\ benefit\ perk|a\ omnikin\ voucher\ benefit\ scheme|a\ omnikin\ voucher\ benefit\ policy|the\ omnikin\ voucher\ benefit\ plan|the\ omnikin\ voucher\ benefit\ package|the\ omnikin\ voucher\ benefits\ plan|the\ omnikin\ voucher\ benefits\ package|the\ omnikin\ voucher\ benefit\ perk|the\ omnikin\ voucher\ benefit\ scheme|omnikin\ voucher\ benefit\ today|omnikin\ voucher\ benefits\ today|omnikin\ voucher\ benefit\ now|omnikin\ voucher\ benefits\ now|omnikin\ voucher\ benefit\ plan\ today|omnikin\ voucher\ benefit\ program\ today|omnikin\ voucher\ benefit\ of\ \$400|omnikin\ voucher\ benefits\ of\ \$400|omnikin\ voucher\ benefit\ worth\ \$400|omnikin\ voucher\ benefits\ worth\ \$400|omnikin\ voucher\ benefit\ up\ to\ \$400|omnikin\ voucher\ benefits\ up\ to\ \$400|omnikin\ voucher\ benefit\ of\ \$600|omnikin\ voucher\ benefits\ of\ \$600|omnikin\ voucher\ benefit\ worth\ \$600|omnikin\ voucher\ benefits\ worth\ \$600|omnikin\ voucher\ benefit\ up\ to\ \$600|omnikin\ voucher\ benefits\ up\ to\ \$600|omnikin\ voucher\ benefit\ of\ \$800|omnikin\ voucher\ benefits\ of\ \$800|omnikin\ voucher\ benefit\ worth\ \$800|omnikin\ voucher\ benefits\ worth\ \$800|omnikin\ voucher\ benefit\ up\ to\ \$800|omnikin\ voucher\ benefits\ up\ to\ \$800|omnikin\ voucher\ benefit\ for\ dads|omnikin\ voucher\ benefits\ for\ dads|omnikin\ voucher\ benefit\ for\ fathers|omnikin\ voucher\ benefits\ for\ fathers|omnikin\ voucher\ benefits\ for\ parents|omnikin\ voucher\ benefit\ for\ crew|omnikin\ voucher\ benefits\ for\ crew|omnikin\ voucher\ benefit\ for\ aides|omnikin\ voucher\ benefits\ for\ aides|omnikin\ voucher\ benefit\ for\ temps|omnikin\ voucher\ benefits\ for\ temps|omnikin\ voucher\ benefit\ for\ helpers|omnikin\ voucher\ benefits\ for\ helpers|omnikin\ voucher\ benefit\ for\ apprentices|omnikin\ voucher\ benefits\ for\ apprentices|omnikin\ voucher\ benefit\ for\ applicants|omnikin\ voucher\ benefits\ for\ applicants|omnikin\ voucher\ benefit\ for\ candidates|omnikin\ voucher\ benefits\ for\ candidates|omnikin\ voucher\ benefit\ for\ executives|omnikin\ voucher\ benefits\ for\ executives|omnikin\ voucher\ benefit\ bonus|omnikin\ voucher\ benefits\ bonus|omnikin\ voucher\ benefit\ grant|omnikin\ voucher\ benefits\ grant|omnikin\ voucher\ benefit\ points|omnikin\ voucher\ benefits\ points|omnikin\ voucher\ benefit\ reward|omnikin\ voucher\ benefits\ reward|omnikin\ voucher\ benefit\ coverage|omnikin\ voucher\ benefits\ coverage|omnikin\ voucher\ benefit\ fund|omnikin\ voucher\ benefits\ fund|omnikin\ voucher\ benefit\ support|omnikin\ voucher\ benefits\ support|additional\ omnikin\ voucher\ benefit|additional\ omnikin\ voucher\ benefits|extra\ omnikin\ voucher\ benefit|extra\ omnikin\ voucher\ benefits|omnikin\ voucher\ benefit\ \$400|omnikin\ voucher\ benefits\ \$400|omnikin\ voucher\ benefit\ \$600|omnikin\ voucher\ benefits\ \$600|omnikin\ voucher\ benefit\ \$800|omnikin\ voucher\ benefits\ \$800|omnikin\ voucher\ benefit\ \$900|omnikin\ voucher\ benefits\ \$900|omnikin\ voucher\ benefit\ of\ \$900|omnikin\ voucher\ benefits\ of\ \$900|omnikin\ voucher\ benefit\ worth\ \$900|omnikin\ voucher\ benefits\ worth\ \$900|omnikin\ voucher\ benefit\ up\ to\ \$900|omnikin\ voucher\ benefits\ up\ to\ \$900|omnikin\ voucher\ benefit\ for\ moms|omnikin\ voucher\ benefits\ for\ moms|omnikin\ voucher\ benefit\ for\ mothers|omnikin\ voucher\ benefits\ for\ mothers|omnikin\ voucher\ benefit\ for\ kids|omnikin\ voucher\ benefits\ for\ kids|omnikin\ voucher\ benefit\ for\ children|omnikin\ voucher\ benefits\ for\ children|omnikin\ voucher\ benefit\ for\ seniors|omnikin\ voucher\ benefits\ for\ seniors|omnikin\ voucher\ benefit\ for\ retirees|omnikin\ voucher\ benefits\ for\ retirees|omnikin\ voucher\ benefit\ for\ veterans|omnikin\ voucher\ benefits\ for\ veterans|omnikin\ voucher\ benefit\ for\ spouses|omnikin\ voucher\ benefits\ for\ spouses|omnikin\ voucher\ benefit\ for\ partners|omnikin\ voucher\ benefits\ for\ partners|omnikin\ voucher\ benefit\ for\ families|omnikin\ voucher\ benefits\ for\ families|omnikin\ voucher\ benefit\ for\ dependents|omnikin\ voucher\ benefits\ for\ dependents|omnikin\ voucher\ benefit\ card|omnikin\ voucher\ benefits\ card|omnikin\ voucher\ benefit\ pass|omnikin\ voucher\ benefits\ pass|omnikin\ voucher\ benefit\ access|omnikin\ voucher\ benefits\ access|omnikin\ voucher\ benefit\ entry|omnikin\ voucher\ benefits\ entry|omnikin\ voucher\ benefit\ \$1000|omnikin\ voucher\ benefits\ \$1000|omnikin\ voucher\ benefit\ worth\ \$1000|omnikin\ voucher\ benefits\ worth\ \$1000|omnikin\ voucher\ benefit\ up\ to\ \$1000|omnikin\ voucher\ benefits\ up\ to\ \$1000|omnikin\ voucher\ benefit\ \$125|omnikin\ voucher\ benefits\ \$125|omnikin\ voucher\ benefit\ \$175|omnikin\ voucher\ benefits\ \$175|omnikin\ voucher\ benefit\ for\ grandparents|omnikin\ voucher\ benefits\ for\ grandparents|omnikin\ voucher\ benefit\ for\ toddlers|omnikin\ voucher\ benefits\ for\ toddlers|omnikin\ voucher\ benefit\ for\ infants|omnikin\ voucher\ benefits\ for\ infants|omnikin\ voucher\ benefit\ for\ babies|omnikin\ voucher\ benefits\ for\ babies|omnikin\ voucher\ benefit\ for\ teens|omnikin\ voucher\ benefits\ for\ teens|omnikin\ voucher\ benefit\ for\ teenagers|omnikin\ voucher\ benefits\ for\ teenagers|omnikin\ voucher\ benefit\ for\ adults|omnikin\ voucher\ benefits\ for\ adults|omnikin\ voucher\ benefit\ for\ women|omnikin\ voucher\ benefits\ for\ women|omnikin\ voucher\ benefit\ for\ men|omnikin\ voucher\ benefits\ for\ men|omnikin\ voucher\ benefit\ for\ girls|omnikin\ voucher\ benefits\ for\ girls|omnikin\ voucher\ benefit\ for\ boys|omnikin\ voucher\ benefits\ for\ boys|omnikin\ voucher\ benefit\ ticket|omnikin\ voucher\ benefits\ ticket|omnikin\ voucher\ benefits\ voucher|omnikin\ voucher\ benefit\ membership|omnikin\ voucher\ benefits\ membership|omnikin\ voucher\ benefit\ subscription|omnikin\ voucher\ benefits\ subscription|omnikin\ voucher\ benefit\ \$1500|omnikin\ voucher\ benefits\ \$1500|omnikin\ voucher\ benefit\ worth\ \$1500|omnikin\ voucher\ benefits\ worth\ \$1500|omnikin\ voucher\ benefit\ up\ to\ \$1500|omnikin\ voucher\ benefits\ up\ to\ \$1500|omnikin\ voucher\ benefit\ \$225|omnikin\ voucher\ benefits\ \$225|omnikin\ voucher\ benefit\ \$275|omnikin\ voucher\ benefits\ \$275|omnikin\ voucher\ benefit\ is\ included|omnikin\ voucher\ benefits\ are\ included|omnikin\ voucher\ benefit\ is\ provided|omnikin\ voucher\ benefits\ are\ provided|omnikin\ voucher\ benefit\ \-\ included|omnikin\ voucher\ benefits\ \-\ included|omnikin\ voucher\ benefit\ \-\ provided|omnikin\ voucher\ benefits\ \-\ provided|a\ monthly\ omnikin\ voucher\ benefit|a\ monthly\ omnikin\ voucher\ benefits|the\ monthly\ omnikin\ voucher\ benefit|omnikin\ voucher\ benefit\ per\ month|omnikin\ voucher\ benefits\ per\ month|omnikin\ voucher\ benefit\ per\ year|omnikin\ voucher\ benefits\ per\ year|omnikin\ voucher\ benefit\ \(worth\ \$100\)|omnikin\ voucher\ benefits\ \(worth\ \$100\)|omnikin\ voucher\ benefit\ \&\ more|omnikin\ voucher\ benefits\ \&\ more|omnikin\ voucher\ benefit\ from\ day\ one|omnikin\ voucher\ benefits\ from\ day\ one|omnikin\ voucher\ benefit\ for\ every\ employee|omnikin\ voucher\ benefits\ for\ every\ employee|omnikin\ voucher\ benefit\ for\ each\ employee|omnikin\ voucher\ benefits\ for\ each\ employee|omnikin\ voucher\ benefit\ for\ every\ worker|omnikin\ voucher\ benefits\ for\ every\ worker|omnikin\ voucher\ benefit\ for\ each\ worker|omnikin\ voucher\ benefits\ for\ each\ worker|omnikin\ voucher\ benefit\ for\ employee|omnikin\ voucher\ benefits\ for\ employee|omnikin\ voucher\ benefit\ for\ worker|omnikin\ voucher\ benefits\ for\ worker|omnikin\ voucher\ benefit\ for\ all\ the\ staff|omnikin\ voucher\ benefits\ for\ all\ the\ staff|omnikin\ voucher\ benefit\ for\ all\ the\ employees|omnikin\ voucher\ benefits\ for\ all\ the\ employees|omnikin\ voucher\ benefit\ perks|omnikin\ voucher\ benefits\ perks|omnikin\ voucher\ benefit\ weekly|omnikin\ voucher\ benefits\ weekly|omnikin\ voucher\ benefit\ \$700|omnikin\ voucher\ benefits\ \$700|omnikin\ voucher\ benefit\ \$500|omnikin\ voucher\ benefits\ \$500|omnikin\ voucher\ benefit\ worth\ \$950|omnikin\ voucher\ benefits\ worth\ \$950|omnikin\ voucher\ benefit\ worth\ \$700|omnikin\ voucher\ benefits\ worth\ \$700|omnikin\ voucher\ benefit\ up\ to\ \$700|omnikin\ voucher\ benefits\ up\ to\ \$700|omnikin\ voucher\ benefit\ for\ sons|omnikin\ voucher\ benefits\ for\ sons|omnikin\ voucher\ benefit\ for\ daughters|omnikin\ voucher\ benefits\ for\ daughters|omnikin\ voucher\ benefit\ for\ siblings|omnikin\ voucher\ benefits\ for\ siblings|omnikin\ voucher\ benefit\ for\ brothers|omnikin\ voucher\ benefits\ for\ brothers|omnikin\ voucher\ benefit\ for\ sisters|omnikin\ voucher\ benefits\ for\ sisters|omnikin\ voucher\ benefit\ for\ husbands|omnikin\ voucher\ benefits\ for\ husbands|omnikin\ voucher\ benefit\ for\ wives|omnikin\ voucher\ benefits\ for\ wives|omnikin\ voucher\ benefit\ for\ grandchildren|omnikin\ voucher\ benefits\ for\ grandchildren|omnikin\ voucher\ benefit\ for\ nieces|omnikin\ voucher\ benefits\ for\ nieces|omnikin\ voucher\ benefit\ for\ nephews|omnikin\ voucher\ benefits\ for\ nephews|omnikin\ voucher\ benefit\ for\ uncles|omnikin\ voucher\ benefits\ for\ uncles|omnikin\ voucher\ benefit\ for\ aunts|omnikin\ voucher\ benefits\ for\ aunts|omnikin\ voucher\ benefit\ for\ cousins|omnikin\ voucher\ benefits\ for\ cousins|omnikin\ voucher\ benefit\ wallet|omnikin\ voucher\ benefits\ wallet|omnikin\ voucher\ benefit\ gift|omnikin\ voucher\ benefits\ gift|omnikin\ voucher\ benefit\ coupon|omnikin\ voucher\ benefits\ coupon|omnikin\ voucher\ benefit\ deal|omnikin\ voucher\ benefits\ deal|omnikin\ voucher\ benefit\ credit\ card|omnikin\ voucher\ benefits\ credit\ card|omnikin\ voucher\ benefit\ gift\ card|omnikin\ voucher\ benefits\ gift\ card|omnikin\ voucher\ benefit\ \$2000|omnikin\ voucher\ benefits\ \$2000|omnikin\ voucher\ benefit\ worth\ \$2000|omnikin\ voucher\ benefits\ worth\ \$2000|omnikin\ voucher\ benefit\ up\ to\ \$2000|omnikin\ voucher\ benefits\ up\ to\ \$2000|omnikin\ voucher\ benefit\ \$325|omnikin\ voucher\ benefits\ \$325|omnikin\ voucher\ benefit\ \$375|omnikin\ voucher\ benefits\ \$375|omnikin\ voucher\ benefit…|omnikin\ voucher\ benefits…|omnikin\ voucher\ benefit\ …|omnikin\ voucher\ benefits\ …|omnikin\ voucher\ benefit\-|omnikin\ voucher\ benefits\-|omnikin\ voucher\ benefit\ \-|omnikin\ voucher\ benefits\ \-|omnikin\ voucher\ benefit–|omnikin\ voucher\ benefits–|omnikin\ voucher\ benefit—|omnikin\ voucher\ benefits—|omnikin\ voucher\ benefit\ wallet\ for\ employees|omnikin\ voucher\ benefits\ wallet\ for\ employees|omnikin\ voucher\ benefit\ wallet\ for\ staff|omnikin\ voucher\ benefits\ wallet\ for\ staff|omnikin\ voucher\ benefit\ for\ in\-laws|omnikin\ voucher\ benefits\ for\ in\-laws|omnikin\ voucher\ benefit\ for\ stepchildren|omnikin\ voucher\ benefits\ for\ stepchildren|omnikin\ voucher\ benefit\ for\ stepkids|omnikin\ voucher\ benefits\ for\ stepkids|omnikin\ voucher\ benefit\ for\ foster\ children|omnikin\ voucher\ benefits\ for\ foster\ children|omnikin\ voucher\ benefit\ for\ adopted\ children|omnikin\ voucher\ benefits\ for\ adopted\ children|omnikin\ voucher\ benefit\ for\ godchildren|omnikin\ voucher\ benefits\ for\ godchildren|omnikin\ voucher\ benefit\ for\ grandsons|omnikin\ voucher\ benefits\ for\ grandsons|omnikin\ voucher\ benefit\ for\ granddaughters|omnikin\ voucher\ benefits\ for\ granddaughters|omnikin\ voucher\ benefit\ for\ great\-grandchildren|omnikin\ voucher\ benefits\ for\ great\-grandchildren|omnikin\ voucher\ benefit\ for\ parents\-in\-law|omnikin\ voucher\ benefits\ for\ parents\-in\-law|omnikin\ voucher\ benefit\ for\ mothers\-in\-law|omnikin\ voucher\ benefits\ for\ mothers\-in\-law|omnikin\ voucher\ benefit\ for\ fathers\-in\-law|omnikin\ voucher\ benefits\ for\ fathers\-in\-law|omnikin\ voucher\ benefit\ for\ sisters\-in\-law|omnikin\ voucher\ benefits\ for\ sisters\-in\-law|omnikin\ voucher\ benefit\ for\ brothers\-in\-law|omnikin\ voucher\ benefits\ for\ brothers\-in\-law|omnikin\ voucher\ benefit\ check|omnikin\ voucher\ benefits\ check|omnikin\ voucher\ benefit\ payout|omnikin\ voucher\ benefits\ payout|omnikin\ voucher\ benefit\ app|omnikin\ voucher\ benefits\ app|omnikin\ voucher\ benefit\ portal|omnikin\ voucher\ benefits\ portal|omnikin\ voucher\ benefit\ account|omnikin\ voucher\ benefits\ account|omnikin\ voucher\ benefit\ balance|omnikin\ voucher\ benefits\ balance|omnikin\ voucher\ benefit\ \$2500|omnikin\ voucher\ benefits\ \$2500|omnikin\ voucher\ benefit\ worth\ \$2500|omnikin\ voucher\ benefits\ worth\ \$2500|omnikin\ voucher\ benefit\ up\ to\ \$2500|omnikin\ voucher\ benefits\ up\ to\ \$2500|omnikin\ voucher\ benefit\ \$100|omnikin\ voucher\ benefits\ \$100|omnikin\ voucher\ benefit\ \$425|omnikin\ voucher\ benefits\ \$425|omnikin\ voucher\ benefit\ \$475|omnikin\ voucher\ benefits\ \$475|omnikin\ voucher\ benefit\ each\ month|omnikin\ voucher\ benefits\ each\ month|omnikin\ voucher\ benefit\ every\ month|omnikin\ voucher\ benefits\ every\ month|omnikin\ voucher\ benefit\ each\ year|omnikin\ voucher\ benefits\ each\ year|omnikin\ voucher\ benefit\ every\ year|omnikin\ voucher\ benefits\ every\ year|omnikin\ voucher\ benefit\ each\ week|omnikin\ voucher\ benefits\ each\ week|omnikin\ voucher\ benefit\ every\ week|omnikin\ voucher\ benefits\ every\ week|omnikin\ voucher\ benefit\ each\ day|omnikin\ voucher\ benefits\ each\ day|omnikin\ voucher\ benefit\ every\ day|omnikin\ voucher\ benefits\ every\ day|omnikin\ voucher\ benefit\ per\ week|omnikin\ voucher\ benefits\ per\ week|omnikin\ voucher\ benefit\ per\ day|omnikin\ voucher\ benefits\ per\ day|omnikin\ voucher\ benefit;|omnikin\ voucher\ benefits;|omnikin\ voucher\ benefit,|omnikin\ voucher\ benefits,|omnikin\ voucher\ benefit\ check\ for\ employees|omnikin\ voucher\ benefits\ check\ for\ employees|omnikin\ voucher\ benefit\ account\ for\ staff|omnikin\ voucher\ benefits\ account\ for\ staff|free\ omnikin\ voucher\ benefits\ for\ all\ staff|free\ omnikin\ voucher\ benefit\ for\ all\ employees|free\ omnikin\ voucher\ benefits\ for\ all\ employees|free\ omnikin\ voucher\ benefits\ for\ team|free\ omnikin\ voucher\ benefit\ for\ volunteers|free\ omnikin\ voucher\ benefits\ for\ volunteers|free\ omnikin\ voucher\ benefit\ for\ workers|free\ omnikin\ voucher\ benefits\ for\ workers|free\ omnikin\ voucher\ benefit\ for\ everyone|free\ omnikin\ voucher\ benefits\ for\ everyone|free\ omnikin\ voucher\ benefit\ for\ team\ members|free\ omnikin\ voucher\ benefits\ for\ team\ members|free\ omnikin\ voucher\ benefit\ for\ colleagues|free\ omnikin\ voucher\ benefits\ for\ colleagues|includes\ omnikin\ voucher\ benefit\ for\ staff|includes\ omnikin\ voucher\ benefits\ for\ staff|includes\ omnikin\ voucher\ benefit\ for\ employees|includes\ omnikin\ voucher\ benefits\ for\ employees|includes\ omnikin\ voucher\ benefit\ for\ all\ staff|includes\ omnikin\ voucher\ benefits\ for\ all\ staff|includes\ omnikin\ voucher\ benefit\ for\ all\ employees|includes\ omnikin\ voucher\ benefits\ for\ all\ employees|includes\ omnikin\ voucher\ benefit\ for\ team|includes\ omnikin\ voucher\ benefits\ for\ team|includes\ omnikin\ voucher\ benefit\ for\ volunteers|includes\ omnikin\ voucher\ benefits\ for\ volunteers|includes\ omnikin\ voucher\ benefit\ for\ workers|includes\ omnikin\ voucher\ benefits\ for\ workers|includes\ omnikin\ voucher\ benefit\ for\ everyone|includes\ omnikin\ voucher\ benefits\ for\ everyone|includes\ omnikin\ voucher\ benefit\ for\ team\ members|includes\ omnikin\ voucher\ benefits\ for\ team\ members|includes\ omnikin\ voucher\ benefit\ for\ colleagues|includes\ omnikin\ voucher\ benefits\ for\ colleagues|with\ omnikin\ voucher\ benefit\ for\ staff|with\ omnikin\ voucher\ benefits\ for\ staff|with\ omnikin\ voucher\ benefit\ for\ employees|with\ omnikin\ voucher\ benefits\ for\ employees|with\ omnikin\ voucher\ benefit\ for\ all\ staff|with\ omnikin\ voucher\ benefits\ for\ all\ staff|with\ omnikin\ voucher\ benefit\ for\ all\ employees|with\ omnikin\ voucher\ benefits\ for\ all\ employees|with\ omnikin\ voucher\ benefit\ for\ team|with\ omnikin\ voucher\ benefits\ for\ team|with\ omnikin\ voucher\ benefit\ for\ volunteers|with\ omnikin\ voucher\ benefits\ for\ volunteers|with\ omnikin\ voucher\ benefit\ for\ workers|with\ omnikin\ voucher\ benefits\ for\ workers|with\ omnikin\ voucher\ benefit\ for\ everyone|with\ omnikin\ voucher\ benefits\ for\ everyone|with\ omnikin\ voucher\ benefit\ for\ team\ members|with\ omnikin\ voucher\ benefits\ for\ team\ members|with\ omnikin\ voucher\ benefit\ for\ colleagues|with\ omnikin\ voucher\ benefits\ for\ colleagues|our\ omnikin\ voucher\ benefits\ for\ employees|our\ omnikin\ voucher\ benefit\ for\ all\ staff|our\ omnikin\ voucher\ benefits\ for\ all\ staff|our\ omnikin\ voucher\ benefit\ for\ all\ employees|our\ omnikin\ voucher\ benefits\ for\ all\ employees|our\ omnikin\ voucher\ benefits\ for\ team|our\ omnikin\ voucher\ benefit\ for\ volunteers|our\ omnikin\ voucher\ benefits\ for\ volunteers|our\ omnikin\ voucher\ benefit\ for\ workers|our\ omnikin\ voucher\ benefits\ for\ workers|our\ omnikin\ voucher\ benefit\ for\ everyone|our\ omnikin\ voucher\ benefits\ for\ everyone|our\ omnikin\ voucher\ benefit\ for\ team\ members|our\ omnikin\ voucher\ benefits\ for\ team\ members|our\ omnikin\ voucher\ benefit\ for\ colleagues|our\ omnikin\ voucher\ benefits\ for\ colleagues|your\ omnikin\ voucher\ benefits\ for\ staff|your\ omnikin\ voucher\ benefit\ for\ employees|your\ omnikin\ voucher\ benefits\ for\ employees|your\ omnikin\ voucher\ benefit\ for\ all\ staff|your\ omnikin\ voucher\ benefits\ for\ all\ staff|your\ omnikin\ voucher\ benefit\ for\ all\ employees|your\ omnikin\ voucher\ benefits\ for\ all\ employees|your\ omnikin\ voucher\ benefit\ for\ team|your\ omnikin\ voucher\ benefits\ for\ team|your\ omnikin\ voucher\ benefit\ for\ volunteers|your\ omnikin\ voucher\ benefits\ for\ volunteers|your\ omnikin\ voucher\ benefit\ for\ workers|your\ omnikin\ voucher\ benefits\ for\ workers|your\ omnikin\ voucher\ benefit\ for\ everyone|your\ omnikin\ voucher\ benefits\ for\ everyone|your\ omnikin\ voucher\ benefit\ for\ team\ members|your\ omnikin\ voucher\ benefits\ for\ team\ members|your\ omnikin\ voucher\ benefit\ for\ colleagues|your\ omnikin\ voucher\ benefits\ for\ colleagues|omnikin\ voucher\ benefit\ for\ widows|omnikin\ voucher\ benefits\ for\ widows|omnikin\ voucher\ benefit\ for\ widowers|omnikin\ voucher\ benefits\ for\ widowers|omnikin\ voucher\ benefit\ for\ orphans|omnikin\ voucher\ benefits\ for\ orphans|omnikin\ voucher\ benefit\ for\ foster\ parents|omnikin\ voucher\ benefits\ for\ foster\ parents|omnikin\ voucher\ benefit\ for\ single\ parents|omnikin\ voucher\ benefits\ for\ single\ parents|omnikin\ voucher\ benefit\ for\ new\ parents|omnikin\ voucher\ benefits\ for\ new\ parents|omnikin\ voucher\ benefit\ for\ expecting\ mothers|omnikin\ voucher\ benefits\ for\ expecting\ mothers|omnikin\ voucher\ benefit\ for\ pregnant\ women|omnikin\ voucher\ benefits\ for\ pregnant\ women|omnikin\ voucher\ benefit\ helpline|omnikin\ voucher\ benefits\ helpline|omnikin\ voucher\ benefit\ hotline|omnikin\ voucher\ benefits\ hotline|omnikin\ voucher\ benefit\ center|omnikin\ voucher\ benefits\ center|omnikin\ voucher\ benefit\ centre|omnikin\ voucher\ benefits\ centre|omnikin\ voucher\ benefit\ office|omnikin\ voucher\ benefits\ office|omnikin\ voucher\ benefit\ desk|omnikin\ voucher\ benefits\ desk|omnikin\ voucher\ benefit\ line|omnikin\ voucher\ benefits\ line|omnikin\ voucher\ benefit\ \$3000|omnikin\ voucher\ benefits\ \$3000|omnikin\ voucher\ benefit\ worth\ \$3000|omnikin\ voucher\ benefits\ worth\ \$3000|omnikin\ voucher\ benefit\ up\ to\ \$3000|omnikin\ voucher\ benefits\ up\ to\ \$3000|omnikin\ voucher\ benefit\ \$525|omnikin\ voucher\ benefits\ \$525|omnikin\ voucher\ benefit\ \$575|omnikin\ voucher\ benefits\ \$575|omnikin\ voucher\ benefit\ twice\ a\ month|omnikin\ voucher\ benefits\ twice\ a\ month|omnikin\ voucher\ benefit\ twice\ a\ year|omnikin\ voucher\ benefits\ twice\ a\ year|omnikin\ voucher\ benefit\ once\ a\ month|omnikin\ voucher\ benefits\ once\ a\ month|omnikin\ voucher\ benefit\ once\ a\ year|omnikin\ voucher\ benefits\ once\ a\ year|omnikin\ voucher\ benefit\.\.|omnikin\ voucher\ benefits\.\.|free\ omnikin\-voucher\ benefit|free\ omnikin\-voucher\ benefits|includes\ omnikin\-voucher\ benefit|includes\ omnikin\-voucher\ benefits|with\ omnikin\-voucher\ benefit|with\ omnikin\-voucher\ benefits|our\ omnikin\-voucher\ benefit|our\ omnikin\-voucher\ benefits|your\ omnikin\-voucher\ benefit|your\ omnikin\-voucher\ benefits|a\ omnikin\-voucher\ benefits|the\ omnikin\-voucher\ benefit|monthly\ omnikin\-voucher\ benefit|monthly\ omnikin\-voucher\ benefits|annual\ omnikin\-voucher\ benefit|annual\ omnikin\-voucher\ benefits|generous\ omnikin\-voucher\ benefit|generous\ omnikin\-voucher\ benefits|paid\ omnikin\-voucher\ benefit|paid\ omnikin\-voucher\ benefits|omnikin\-voucher\ benefits\ for\ employees|omnikin\-voucher\ benefits\ for\ all\ staff|omnikin\-voucher\ benefits\ for\ all\ employees|omnikin\-voucher\ benefits\ for\ team|omnikin\-voucher\ benefit\ for\ volunteers|omnikin\-voucher\ benefits\ for\ volunteers|omnikin\-voucher\ benefit\ for\ workers|omnikin\-voucher\ benefits\ for\ workers|omnikin\-voucher\ benefit\ for\ everyone|omnikin\-voucher\ benefits\ for\ everyone|omnikin\-voucher\ benefit\ for\ team\ members|omnikin\-voucher\ benefits\ for\ team\ members|omnikin\-voucher\ benefit\ for\ colleagues|omnikin\-voucher\ benefits\ for\ colleagues|omnikin\-voucher\ benefit\ for\ contractors|omnikin\-voucher\ benefits\ for\ contractors|omnikin\-voucher\ benefit\ for\ interns|omnikin\-voucher\ benefits\ for\ interns|omnikin\-voucher\ benefit\ package|omnikin\-voucher\ benefits\ package|omnikin\-voucher\ benefit\ scheme|omnikin\-voucher\ benefits\ scheme|omnikin\-voucher\ benefit\ policy|omnikin\-voucher\ benefits\ policy|omnikin\-voucher\ benefit\ perk|omnikin\-voucher\ benefits\ perk|omnikin\-voucher\ benefit\ options|omnikin\-voucher\ benefits\ options|omnikin\ voucher\ benefit\ \$3500|omnikin\ voucher\ benefits\ \$3500|omnikin\ voucher\ benefit\ worth\ \$3500|omnikin\ voucher\ benefits\ worth\ \$3500|omnikin\ voucher\ benefit\ up\ to\ \$3500|omnikin\ voucher\ benefits\ up\ to\ \$3500|omnikin\ voucher\ benefit\ \$625|omnikin\ voucher\ benefits\ \$625|omnikin\ voucher\ benefit\ \$675|omnikin\ voucher\ benefits\ \$675|omnikin\ voucher\ benefit\ for\ stepparents|omnikin\ voucher\ benefits\ for\ stepparents|omnikin\ voucher\ benefit\ for\ stepmothers|omnikin\ voucher\ benefits\ for\ stepmothers|omnikin\ voucher\ benefit\ for\ stepfathers|omnikin\ voucher\ benefits\ for\ stepfathers|omnikin\ voucher\ benefit\ for\ godparents|omnikin\ voucher\ benefits\ for\ godparents|omnikin\ voucher\ benefit\ for\ godmothers|omnikin\ voucher\ benefits\ for\ godmothers|omnikin\ voucher\ benefit\ for\ godfathers|omnikin\ voucher\ benefits\ for\ godfathers|omnikin\ voucher\ benefit\ for\ boyfriends|omnikin\ voucher\ benefits\ for\ boyfriends|omnikin\ voucher\ benefit\ for\ girlfriends|omnikin\ voucher\ benefits\ for\ girlfriends|omnikin\ voucher\ benefit\ marketplace|omnikin\ voucher\ benefits\ marketplace|omnikin\ voucher\ benefit\ store|omnikin\ voucher\ benefits\ store|omnikin\ voucher\ benefit\ shop|omnikin\ voucher\ benefits\ shop|omnikin\ voucher\ benefit\ catalog|omnikin\ voucher\ benefits\ catalog|omnikin\ voucher\ benefit\ catalogue|omnikin\ voucher\ benefits\ catalogue|omnikin\ voucher\ benefit\ directory|omnikin\ voucher\ benefits\ directory|omnikin\ voucher\ benefit\ guide|omnikin\ voucher\ benefits\ guide|omnikin\ voucher\ benefit\ handbook|omnikin\ voucher\ benefits\ handbook|omnikin\ voucher\ benefit\ every\ other\ month|omnikin\ voucher\ benefits\ every\ other\ month|omnikin\ voucher\ benefit\ every\ other\ year|omnikin\ voucher\ benefits\ every\ other\ year|omnikin\ voucher\ benefit\ every\ other\ week|omnikin\ voucher\ benefits\ every\ other\ week|omnikin\ voucher\ benefit\ twice\ weekly|omnikin\ voucher\ benefits\ twice\ weekly|omnikin\ voucher\ benefit\ twice\ monthly|omnikin\ voucher\ benefits\ twice\ monthly|omnikin\ voucher\ benefit\ twice\ yearly|omnikin\ voucher\ benefits\ twice\ yearly|omnikin\ voucher\ benefit\ once\ weekly|omnikin\ voucher\ benefits\ once\ weekly|omnikin\ voucher\ benefits\.\.\.|"omnikin\ voucher\ benefit"|"omnikin\ voucher\ benefits"|'omnikin\ voucher\ benefit'|'omnikin\ voucher\ benefits'|“omnikin\ voucher\ benefit”|“omnikin\ voucher\ benefits”|‘omnikin\ voucher\ benefit’|‘omnikin\ voucher\ benefits’|\[omnikin\ voucher\ benefit\]|\[omnikin\ voucher\ benefits\]|\{omnikin\ voucher\ benefit\}|\{omnikin\ voucher\ benefits\}|«omnikin\ voucher\ benefit»|«omnikin\ voucher\ benefits»|\(omnikin\ voucher\ benefit|\(omnikin\ voucher\ benefits|\[omnikin\ voucher\ benefit|\[omnikin\ voucher\ benefits|omnikin​\ voucher\ benefit|omnikin​\ voucher\ benefits|omnikin\ voucher\ bene​fit|omnikin\ voucher\ bene​fits|omnikin‌\ voucher\ benefit|omnikin‌\ voucher\ benefits|omnikin\ voucher\ bene‌fit|omnikin\ voucher\ bene‌fits|omnikin‍\ voucher\ benefit|omnikin‍\ voucher\ benefits|omnikin\ voucher\ bene‍fit|omnikin\ voucher\ bene‍fits|omnikin­\ voucher\ benefit|omnikin­\ voucher\ benefits|omnikin\ voucher\ bene­fit|omnikin\ voucher\ bene­fits|omnikin⁠\ voucher\ benefit|omnikin⁠\ voucher\ benefits|omnikin\ voucher\ bene⁠fit|omnikin\ voucher\ bene⁠fits|omnikin﻿\ voucher\ benefit|omnikin﻿\ voucher\ benefits|omnikin\ voucher\ bene﻿fit|omnikin\ voucher\ bene﻿fits|omnikin\ voucher\ benefit\ \&\ perks|omnikin\ voucher\ benefits\ \&\ perks|omnikin\ voucher\ benefit\ \+\ perks|omnikin\ voucher\ benefits\ \+\ perks|omnikin\ voucher\ benefit\ \&\ benefits|omnikin\ voucher\ benefits\ \&\ benefits|omnikin\ voucher\ benefit\ \+\ benefits|omnikin\ voucher\ benefits\ \+\ benefits|omnikin\ voucher\ benefit\ \&\ extras|omnikin\ voucher\ benefits\ \&\ extras|omnikin\ voucher\ benefit\ \+\ extras|omnikin\ voucher\ benefits\ \+\ extras|plus\ omnikin\ voucher\ benefit|plus\ omnikin\ voucher\ benefits|plus\ omnikin\ voucher\ benefit\ program|plus\ omnikin\ voucher\ benefits\ program|also\ omnikin\ voucher\ benefit|also\ omnikin\ voucher\ benefits|also\ omnikin\ voucher\ benefit\ program|also\ omnikin\ voucher\ benefits\ program|our\ omnikin\ voucher\ benefit\ scheme|our\ omnikin\ voucher\ benefits\ scheme|our\ omnikin\ voucher\ benefit\ perk|our\ omnikin\ voucher\ benefits\ perk|your\ omnikin\ voucher\ benefits\ program|your\ omnikin\ voucher\ benefits\ plan|your\ omnikin\ voucher\ benefit\ package|your\ omnikin\ voucher\ benefits\ package|your\ omnikin\ voucher\ benefit\ scheme|your\ omnikin\ voucher\ benefits\ scheme|your\ omnikin\ voucher\ benefit\ perk|your\ omnikin\ voucher\ benefits\ perk|the\ omnikin\ voucher\ benefits\ program|the\ omnikin\ voucher\ benefits\ scheme|the\ omnikin\ voucher\ benefits\ perk|a\ omnikin\ voucher\ benefits\ scheme|a\ omnikin\ voucher\ benefits\ perk|free\ omnikin\ voucher\ benefit\ package|free\ omnikin\ voucher\ benefits\ package|free\ omnikin\ voucher\ benefit\ scheme|free\ omnikin\ voucher\ benefits\ scheme|free\ omnikin\ voucher\ benefit\ perk|free\ omnikin\ voucher\ benefits\ perk|staff\ omnikin\ voucher\ benefits\ program|staff\ omnikin\ voucher\ benefit\ plan|staff\ omnikin\ voucher\ benefits\ plan|staff\ omnikin\ voucher\ benefit\ package|staff\ omnikin\ voucher\ benefits\ package|staff\ omnikin\ voucher\ benefit\ scheme|staff\ omnikin\ voucher\ benefits\ scheme|staff\ omnikin\ voucher\ benefit\ perk|staff\ omnikin\ voucher\ benefits\ perk|employee\ omnikin\ voucher\ benefits\ plan|employee\ omnikin\ voucher\ benefit\ package|employee\ omnikin\ voucher\ benefits\ package|employee\ omnikin\ voucher\ benefit\ scheme|employee\ omnikin\ voucher\ benefits\ scheme|employee\ omnikin\ voucher\ benefit\ perk|employee\ omnikin\ voucher\ benefits\ perk|monthly\ omnikin\ voucher\ benefit\ scheme|monthly\ omnikin\ voucher\ benefits\ scheme|monthly\ omnikin\ voucher\ benefit\ perk|monthly\ omnikin\ voucher\ benefits\ perk|annual\ omnikin\ voucher\ benefits\ program|annual\ omnikin\ voucher\ benefits\ plan|annual\ omnikin\ voucher\ benefits\ package|annual\ omnikin\ voucher\ benefit\ scheme|annual\ omnikin\ voucher\ benefits\ scheme|annual\ omnikin\ voucher\ benefit\ perk|annual\ omnikin\ voucher\ benefits\ perk|generous\ omnikin\ voucher\ benefits\ plan|generous\ omnikin\ voucher\ benefits\ package|generous\ omnikin\ voucher\ benefit\ scheme|generous\ omnikin\ voucher\ benefits\ scheme|generous\ omnikin\ voucher\ benefit\ perk|generous\ omnikin\ voucher\ benefits\ perk|paid\ omnikin\ voucher\ benefit\ program|paid\ omnikin\ voucher\ benefits\ program|paid\ omnikin\ voucher\ benefit\ plan|paid\ omnikin\ voucher\ benefits\ plan|paid\ omnikin\ voucher\ benefit\ package|paid\ omnikin\ voucher\ benefits\ package|paid\ omnikin\ voucher\ benefit\ scheme|paid\ omnikin\ voucher\ benefits\ scheme|paid\ omnikin\ voucher\ benefit\ perk|paid\ omnikin\ voucher\ benefits\ perk|includes\ omnikin\ voucher\ benefits\ program|includes\ omnikin\ voucher\ benefit\ plan|includes\ omnikin\ voucher\ benefits\ plan|includes\ omnikin\ voucher\ benefit\ package|includes\ omnikin\ voucher\ benefits\ package|includes\ omnikin\ voucher\ benefit\ scheme|includes\ omnikin\ voucher\ benefits\ scheme|includes\ omnikin\ voucher\ benefit\ perk|includes\ omnikin\ voucher\ benefits\ perk|with\ omnikin\ voucher\ benefit\ program|with\ omnikin\ voucher\ benefits\ program|with\ omnikin\ voucher\ benefit\ plan|with\ omnikin\ voucher\ benefits\ plan|with\ omnikin\ voucher\ benefit\ package|with\ omnikin\ voucher\ benefits\ package|with\ omnikin\ voucher\ benefit\ scheme|with\ omnikin\ voucher\ benefits\ scheme|with\ omnikin\ voucher\ benefit\ perk|with\ omnikin\ voucher\ benefits\ perk|omnikin\ voucher\ benefit\ for\ fiances|omnikin\ voucher\ benefits\ for\ fiances|omnikin\ voucher\ benefit\ for\ fiancees|omnikin\ voucher\ benefits\ for\ fiancees|omnikin\ voucher\ benefit\ for\ roommates|omnikin\ voucher\ benefits\ for\ roommates|omnikin\ voucher\ benefit\ for\ housemates|omnikin\ voucher\ benefits\ for\ housemates|omnikin\ voucher\ benefit\ for\ neighbors|omnikin\ voucher\ benefits\ for\ neighbors|omnikin\ voucher\ benefit\ for\ neighbours|omnikin\ voucher\ benefits\ for\ neighbours|omnikin\ voucher\ benefit\ for\ guests|omnikin\ voucher\ benefits\ for\ guests|omnikin\ voucher\ benefit\ for\ visitors|omnikin\ voucher\ benefits\ for\ visitors|omnikin\ voucher\ benefit\ lounge|omnikin\ voucher\ benefits\ lounge|omnikin\ voucher\ benefit\ room|omnikin\ voucher\ benefits\ room|omnikin\ voucher\ benefit\ space|omnikin\ voucher\ benefits\ space|omnikin\ voucher\ benefit\ area|omnikin\ voucher\ benefits\ area|omnikin\ voucher\ benefit\ zone|omnikin\ voucher\ benefits\ zone|omnikin\ voucher\ benefit\ corner|omnikin\ voucher\ benefits\ corner|omnikin\ voucher\ benefit\ hub|omnikin\ voucher\ benefits\ hub|omnikin\ voucher\ benefit\ club|omnikin\ voucher\ benefits\ club|omnikin\ voucher\ benefit\ \$4000|omnikin\ voucher\ benefits\ \$4000|omnikin\ voucher\ benefit\ worth\ \$4000|omnikin\ voucher\ benefits\ worth\ \$4000|omnikin\ voucher\ benefit\ up\ to\ \$4000|omnikin\ voucher\ benefits\ up\ to\ \$4000|omnikin\ voucher\ benefit\ \$725|omnikin\ voucher\ benefits\ \$725|omnikin\ voucher\ benefit\ \$775|omnikin\ voucher\ benefits\ \$775|omnikin\ voucher\ benefit\ every\ fortnight|omnikin\ voucher\ benefits\ every\ fortnight|omnikin\ voucher\ benefit\ fortnightly|omnikin\ voucher\ benefits\ fortnightly|omnikin\ voucher\ benefit\ biweekly|omnikin\ voucher\ benefits\ biweekly|omnikin\ voucher\ benefit\ every\ two\ weeks|omnikin\ voucher\ benefits\ every\ two\ weeks|omnikin\ voucher\ benefit\ every\ two\ months|omnikin\ voucher\ benefits\ every\ two\ months|omnikin\ voucher\ benefit\~|omnikin\ voucher\ benefits\~|omnikin\ voucher\ benefit\*|omnikin\ voucher\ benefits\*|omnikin\ voucher\ benefit\ for\ landlords|omnikin\ voucher\ benefits\ for\ landlords|omnikin\ voucher\ benefit\ for\ landladies|omnikin\ voucher\ benefits\ for\ landladies|omnikin\ voucher\ benefit\ for\ tenants|omnikin\ voucher\ benefits\ for\ tenants|omnikin\ voucher\ benefit\ for\ renters|omnikin\ voucher\ benefits\ for\ renters|omnikin\ voucher\ benefit\ for\ homeowners|omnikin\ voucher\ benefits\ for\ homeowners|omnikin\ voucher\ benefit\ for\ residents|omnikin\ voucher\ benefits\ for\ residents|omnikin\ voucher\ benefit\ for\ occupants|omnikin\ voucher\ benefits\ for\ occupants|omnikin\ voucher\ benefit\ for\ dwellers|omnikin\ voucher\ benefits\ for\ dwellers|omnikin\ voucher\ benefit\ for\ lodgers|omnikin\ voucher\ benefits\ for\ lodgers|omnikin\ voucher\ benefit\ for\ boarders|omnikin\ voucher\ benefits\ for\ boarders|omnikin\ voucher\ benefit\ arena|omnikin\ voucher\ benefits\ arena|omnikin\ voucher\ benefit\ stadium|omnikin\ voucher\ benefits\ stadium|omnikin\ voucher\ benefit\ venue|omnikin\ voucher\ benefits\ venue|omnikin\ voucher\ benefit\ campus|omnikin\ voucher\ benefits\ campus|omnikin\ voucher\ benefit\ facility|omnikin\ voucher\ benefits\ facility|omnikin\ voucher\ benefit\ complex|omnikin\ voucher\ benefits\ complex|omnikin\ voucher\ benefit\ pavilion|omnikin\ voucher\ benefits\ pavilion|omnikin\ voucher\ benefit\ terrace|omnikin\ voucher\ benefits\ terrace|omnikin\ voucher\ benefit\ balcony|omnikin\ voucher\ benefits\ balcony|omnikin\ voucher\ benefit\ deck|omnikin\ voucher\ benefits\ deck|omnikin\ voucher\ benefit\ patio|omnikin\ voucher\ benefits\ patio|omnikin\ voucher\ benefit\ \$4500|omnikin\ voucher\ benefits\ \$4500|omnikin\ voucher\ benefit\ worth\ \$4500|omnikin\ voucher\ benefits\ worth\ \$4500|omnikin\ voucher\ benefit\ up\ to\ \$4500|omnikin\ voucher\ benefits\ up\ to\ \$4500|omnikin\ voucher\ benefit\ \$825|omnikin\ voucher\ benefits\ \$825|omnikin\ voucher\ benefit\ \$875|omnikin\ voucher\ benefits\ \$875|omnikin\ voucher\ benefit\ each\ quarter|omnikin\ voucher\ benefits\ each\ quarter|omnikin\ voucher\ benefit\ per\ quarter|omnikin\ voucher\ benefits\ per\ quarter|omnikin\ voucher\ benefit\ every\ semester|omnikin\ voucher\ benefits\ every\ semester|omnikin\ voucher\ benefit\ each\ semester|omnikin\ voucher\ benefits\ each\ semester|omnikin\ voucher\ benefit\ per\ semester|omnikin\ voucher\ benefits\ per\ semester|omnikin\ voucher\ benefit\ every\ trimester|omnikin\ voucher\ benefits\ every\ trimester|omnikin\ voucher\ benefit\^|omnikin\ voucher\ benefits\^|omnikin\ voucher\ benefit\#|omnikin\ voucher\ benefits\#|omnikin\ voucher\ benefit@|omnikin\ voucher\ benefits@|•omnikin\ voucher\ benefit|•omnikin\ voucher\ benefits|\*\ omnikin\ voucher\ benefit|\*\ omnikin\ voucher\ benefits|>\ omnikin\ voucher\ benefit|>\ omnikin\ voucher\ benefits|—\ omnikin\ voucher\ benefit|—\ omnikin\ voucher\ benefits|–\ omnikin\ voucher\ benefit|–\ omnikin\ voucher\ benefits|enjoy\ omnikin\ voucher\ benefit|enjoy\ omnikin\ voucher\ benefits|enjoy\ omnikin\ voucher\ benefit\ program|enjoy\ omnikin\ voucher\ benefits\ program|get\ omnikin\ voucher\ benefit|get\ omnikin\ voucher\ benefits|get\ omnikin\ voucher\ benefit\ program|get\ omnikin\ voucher\ benefits\ program|receive\ omnikin\ voucher\ benefit|receive\ omnikin\ voucher\ benefits|receive\ omnikin\ voucher\ benefit\ program|receive\ omnikin\ voucher\ benefits\ program|offering\ omnikin\ voucher\ benefit|offering\ omnikin\ voucher\ benefits|offering\ omnikin\ voucher\ benefit\ program|offering\ omnikin\ voucher\ benefits\ program|providing\ omnikin\ voucher\ benefit|providing\ omnikin\ voucher\ benefits|providing\ omnikin\ voucher\ benefit\ program|providing\ omnikin\ voucher\ benefits\ program|featuring\ omnikin\ voucher\ benefit|featuring\ omnikin\ voucher\ benefits|featuring\ omnikin\ voucher\ benefit\ program|featuring\ omnikin\ voucher\ benefits\ program|omnikin\ voucher\ benefit\ \&\ rewards|omnikin\ voucher\ benefits\ \&\ rewards|omnikin\ voucher\ benefit\ \+\ rewards|omnikin\ voucher\ benefits\ \+\ rewards|omnikin\ voucher\ benefit\ \&\ savings|omnikin\ voucher\ benefits\ \&\ savings|omnikin\ voucher\ benefit\ \+\ savings|omnikin\ voucher\ benefits\ \+\ savings|omnikin\ voucher\ benefit\ \&\ discounts|omnikin\ voucher\ benefits\ \&\ discounts|omnikin\ voucher\ benefit\ \+\ discounts|omnikin\ voucher\ benefits\ \+\ discounts|‹omnikin\ voucher\ benefit›|‹omnikin\ voucher\ benefits›|„omnikin\ voucher\ benefit“|„omnikin\ voucher\ benefits“|〈omnikin\ voucher\ benefit〉|〈omnikin\ voucher\ benefits〉|​omnikin\ voucher\ benefit|​omnikin\ voucher\ benefits|omnikin\ voucher\ benefit​|omnikin\ voucher\ benefits​|⁠omnikin\ voucher\ benefit|⁠omnikin\ voucher\ benefits|omnikin\ voucher\ benefit⁠|omnikin\ voucher\ benefits⁠|﻿omnikin\ voucher\ benefit|﻿omnikin\ voucher\ benefits|omnikin\ voucher\ benefit﻿|omnikin\ voucher\ benefits﻿|great\ omnikin\ voucher\ benefit|great\ omnikin\ voucher\ benefits|great\ omnikin\ voucher\ benefit\ program|discounted\ omnikin\ voucher\ benefit|discounted\ omnikin\ voucher\ benefits|discounted\ omnikin\ voucher\ benefit\ program|employer\-paid\ omnikin\ voucher\ benefit|employer\-paid\ omnikin\ voucher\ benefits|employer\-paid\ omnikin\ voucher\ benefit\ program|company\-paid\ omnikin\ voucher\ benefit|company\-paid\ omnikin\ voucher\ benefits|company\-paid\ omnikin\ voucher\ benefit\ program|exclusive\ omnikin\ voucher\ benefit|exclusive\ omnikin\ voucher\ benefits|exclusive\ omnikin\ voucher\ benefit\ program|premium\ omnikin\ voucher\ benefit|premium\ omnikin\ voucher\ benefits|premium\ omnikin\ voucher\ benefit\ program|omnikin\ voucher\ benefit\ after\ probation|omnikin\ voucher\ benefits\ after\ probation|omnikin\ voucher\ benefit\ for\ part\-time\ employees|omnikin\ voucher\ benefits\ for\ part\-time\ employees|omnikin\ voucher\ benefit\ for\ full\-time\ employees|omnikin\ voucher\ benefits\ for\ full\-time\ employees|omnikin\ voucher\ benefit\?\?|omnikin\ voucher\ benefits\?\?|omnikin\ voucher\ benefits!\?|omnikin\ voucher\ benefit\ for\ customers|omnikin\ voucher\ benefits\ for\ customers|omnikin\ voucher\ benefit\ for\ clients|omnikin\ voucher\ benefits\ for\ clients|omnikin\ voucher\ benefits\ for\ members|omnikin\ voucher\ benefit\ for\ subscribers|omnikin\ voucher\ benefits\ for\ subscribers|omnikin\ voucher\ benefit\ for\ patrons|omnikin\ voucher\ benefits\ for\ patrons|omnikin\ voucher\ benefit\ for\ shoppers|omnikin\ voucher\ benefits\ for\ shoppers|omnikin\ voucher\ benefit\ for\ buyers|omnikin\ voucher\ benefits\ for\ buyers|omnikin\ voucher\ benefit\ for\ users|omnikin\ voucher\ benefits\ for\ users|omnikin\ voucher\ benefit\ studio|omnikin\ voucher\ benefits\ studio|omnikin\ voucher\ benefit\ gymnasium|omnikin\ voucher\ benefits\ gymnasium|omnikin\ voucher\ benefit\ courtyard|omnikin\ voucher\ benefits\ courtyard|omnikin\ voucher\ benefit\ garden|omnikin\ voucher\ benefits\ garden|omnikin\ voucher\ benefit\ rooftop|omnikin\ voucher\ benefits\ rooftop|omnikin\ voucher\ benefit\ clubhouse|omnikin\ voucher\ benefits\ clubhouse|omnikin\ voucher\ benefit\ lodge|omnikin\ voucher\ benefits\ lodge|omnikin\ voucher\ benefit\ resort|omnikin\ voucher\ benefits\ resort|omnikin\ voucher\ benefit\ \$5000|omnikin\ voucher\ benefits\ \$5000|omnikin\ voucher\ benefit\ worth\ \$5000|omnikin\ voucher\ benefits\ worth\ \$5000|omnikin\ voucher\ benefit\ up\ to\ \$5000|omnikin\ voucher\ benefits\ up\ to\ \$5000|omnikin\ voucher\ benefit\ \$925|omnikin\ voucher\ benefits\ \$925|omnikin\ voucher\ benefit\ \$975|omnikin\ voucher\ benefits\ \$975|omnikin\ voucher\ benefit\ per\ annum|omnikin\ voucher\ benefits\ per\ annum|omnikin\ voucher\ benefit\ each\ trimester|omnikin\ voucher\ benefits\ each\ trimester|omnikin\ voucher\ benefit\ per\ trimester|omnikin\ voucher\ benefits\ per\ trimester|omnikin\ voucher\ benefit\ every\ academic\ year|omnikin\ voucher\ benefits\ every\ academic\ year|omnikin\ voucher\ benefit\ each\ academic\ year|omnikin\ voucher\ benefits\ each\ academic\ year|claim\ omnikin\ voucher\ benefit|claim\ omnikin\ voucher\ benefits|redeem\ omnikin\ voucher\ benefit|redeem\ omnikin\ voucher\ benefits|unlock\ omnikin\ voucher\ benefit|unlock\ omnikin\ voucher\ benefits|access\ omnikin\ voucher\ benefit|access\ omnikin\ voucher\ benefits|explore\ omnikin\ voucher\ benefit|explore\ omnikin\ voucher\ benefits|discover\ omnikin\ voucher\ benefit|discover\ omnikin\ voucher\ benefits|omnikin\ voucher\ benefit\ \&\ bonuses|omnikin\ voucher\ benefits\ \&\ bonuses|omnikin\ voucher\ benefit\ \+\ bonuses|omnikin\ voucher\ benefits\ \+\ bonuses|omnikin\ voucher\ benefit\ \&\ offers|omnikin\ voucher\ benefits\ \&\ offers|omnikin\ voucher\ benefit\ \+\ offers|omnikin\ voucher\ benefits\ \+\ offers|omnikin\ voucher\ benefit\ \&\ deals|omnikin\ voucher\ benefits\ \&\ deals|omnikin\ voucher\ benefit\ \+\ deals|omnikin\ voucher\ benefits\ \+\ deals|《omnikin\ voucher\ benefit》|《omnikin\ voucher\ benefits》|「omnikin\ voucher\ benefit」|「omnikin\ voucher\ benefits」|【omnikin\ voucher\ benefit】|【omnikin\ voucher\ benefits】|omnikin\ voucher\ benefit%|omnikin\ voucher\ benefits%|amazing\ omnikin\ voucher\ benefit|amazing\ omnikin\ voucher\ benefits|amazing\ omnikin\ voucher\ benefit\ program|wonderful\ omnikin\ voucher\ benefit|wonderful\ omnikin\ voucher\ benefits|wonderful\ omnikin\ voucher\ benefit\ program|outstanding\ omnikin\ voucher\ benefit|outstanding\ omnikin\ voucher\ benefits|outstanding\ omnikin\ voucher\ benefit\ program|exceptional\ omnikin\ voucher\ benefit|exceptional\ omnikin\ voucher\ benefits|exceptional\ omnikin\ voucher\ benefit\ program|special\ omnikin\ voucher\ benefit|special\ omnikin\ voucher\ benefits|special\ omnikin\ voucher\ benefit\ program|unique\ omnikin\ voucher\ benefit|unique\ omnikin\ voucher\ benefits|unique\ omnikin\ voucher\ benefit\ program|\$200\ omnikin\ voucher\ benefit|\$200\ omnikin\ voucher\ benefits|\$500\ omnikin\ voucher\ benefit|\$500\ omnikin\ voucher\ benefits|omnikin\ voucher\ benefit\ up\ to\ \$500|omnikin\ voucher\ benefits\ up\ to\ \$500|omnikin\ voucher\ benefit\ on\ fridays|omnikin\ voucher\ benefits\ on\ fridays|omnikin\ voucher\ benefit\ on\ weekends|omnikin\ voucher\ benefits\ on\ weekends|omnikin\ voucher\ benefit\ every\ friday|omnikin\ voucher\ benefit\ each\ friday|omnikin\ voucher\ benefit\ for\ athletes|omnikin\ voucher\ benefits\ for\ athletes|omnikin\ voucher\ benefit\ for\ players|omnikin\ voucher\ benefits\ for\ players|omnikin\ voucher\ benefit\ for\ coaches|omnikin\ voucher\ benefits\ for\ coaches|omnikin\ voucher\ benefit\ for\ referees|omnikin\ voucher\ benefits\ for\ referees|omnikin\ voucher\ benefit\ for\ spectators|omnikin\ voucher\ benefits\ for\ spectators|omnikin\ voucher\ benefit\ for\ fans|omnikin\ voucher\ benefits\ for\ fans|omnikin\ voucher\ benefit\ for\ supporters|omnikin\ voucher\ benefits\ for\ supporters|omnikin\ voucher\ benefit\ field|omnikin\ voucher\ benefits\ field|omnikin\ voucher\ benefit\ court|omnikin\ voucher\ benefits\ court|omnikin\ voucher\ benefit\ pitch|omnikin\ voucher\ benefits\ pitch|omnikin\ voucher\ benefit\ rink|omnikin\ voucher\ benefits\ rink|omnikin\ voucher\ benefit\ pool|omnikin\ voucher\ benefits\ pool|omnikin\ voucher\ benefit\ track|omnikin\ voucher\ benefits\ track|omnikin\ voucher\ benefit\ trail|omnikin\ voucher\ benefits\ trail|omnikin\ voucher\ benefit\ beach|omnikin\ voucher\ benefits\ beach|omnikin\ voucher\ benefit\ \$5500|omnikin\ voucher\ benefits\ \$5500|omnikin\ voucher\ benefit\ worth\ \$5500|omnikin\ voucher\ benefits\ worth\ \$5500|omnikin\ voucher\ benefit\ up\ to\ \$5500|omnikin\ voucher\ benefits\ up\ to\ \$5500|omnikin\ voucher\ benefit\ \$1025|omnikin\ voucher\ benefits\ \$1025|omnikin\ voucher\ benefit\ \$1075|omnikin\ voucher\ benefits\ \$1075|omnikin\ voucher\ benefit\ each\ season|omnikin\ voucher\ benefits\ each\ season|omnikin\ voucher\ benefit\ per\ season|omnikin\ voucher\ benefits\ per\ season|omnikin\ voucher\ benefit\ every\ term|omnikin\ voucher\ benefits\ every\ term|omnikin\ voucher\ benefit\ each\ term|omnikin\ voucher\ benefits\ each\ term|omnikin\ voucher\ benefit\ per\ term|omnikin\ voucher\ benefits\ per\ term|join\ omnikin\ voucher\ benefit|join\ omnikin\ voucher\ benefits|try\ omnikin\ voucher\ benefit|try\ omnikin\ voucher\ benefits|book\ omnikin\ voucher\ benefit|book\ omnikin\ voucher\ benefits|reserve\ omnikin\ voucher\ benefit|reserve\ omnikin\ voucher\ benefits|schedule\ omnikin\ voucher\ benefit|schedule\ omnikin\ voucher\ benefits|attend\ omnikin\ voucher\ benefit|attend\ omnikin\ voucher\ benefits|omnikin\ voucher\ benefit\ \&\ prizes|omnikin\ voucher\ benefits\ \&\ prizes|omnikin\ voucher\ benefit\ \+\ prizes|omnikin\ voucher\ benefits\ \+\ prizes|omnikin\ voucher\ benefit\ \&\ gifts|omnikin\ voucher\ benefits\ \&\ gifts|omnikin\ voucher\ benefit\ \+\ gifts|omnikin\ voucher\ benefits\ \+\ gifts|omnikin\ voucher\ benefit\ \&\ treats|omnikin\ voucher\ benefits\ \&\ treats|omnikin\ voucher\ benefit\ \+\ treats|omnikin\ voucher\ benefits\ \+\ treats|〔omnikin\ voucher\ benefit〕|〔omnikin\ voucher\ benefits〕|『omnikin\ voucher\ benefit』|『omnikin\ voucher\ benefits』|omnikin\ voucher\ benefit_|omnikin\ voucher\ benefits_|omnikin\ voucher\ benefit>|omnikin\ voucher\ benefits>|our\ weekly\ omnikin\ voucher\ benefit|our\ weekly\ omnikin\ voucher\ benefits|our\ monthly\ omnikin\ voucher\ benefit|our\ monthly\ omnikin\ voucher\ benefits|omnikin\ voucher\ benefits\ of\ \$75|weekly\ omnikin\ voucher\ benefits\ package|omnikin\ voucher\ benefit\ for\ casual\ staff|omnikin\ voucher\ benefits\ for\ casual\ staff|omnikin\ voucher\ benefit\ for\ agency\ staff|omnikin\ voucher\ benefits\ for\ agency\ staff|omnikin\ voucher\ benefit\ for\ associates|omnikin\ voucher\ benefits\ for\ associates|omnikin\ voucher\ benefit\ for\ consultants|omnikin\ voucher\ benefits\ for\ consultants|omnikin\ voucher\ benefit\ for\ bar\ staff|omnikin\ voucher\ benefits\ for\ bar\ staff|omnikin\ voucher\ benefit\ for\ leadership|omnikin\ voucher\ benefits\ for\ leadership|omnikin\ voucher\ benefit\ for\ supervisors|omnikin\ voucher\ benefits\ for\ supervisors|omnikin\ voucher\ benefit\ of\ 200\ dollars|omnikin\ voucher\ benefits\ of\ 200\ dollars|omnikin\ voucher\ benefit\ for\ employees\ only|omnikin\ voucher\ benefits\ for\ employees\ only|omnikin\ voucher\ benefit\ up\ to\ \$50|omnikin\ voucher\ benefits\ up\ to\ \$50|omnikin\ voucher\ benefit\ \$50|omnikin\ voucher\ benefits\ \$50|omnikin\ voucher\ benefit\ \-\ free|omnikin\ voucher\ benefits\ \-\ free|omnikin\ voucher\ benefit\ starting\ now|omnikin\ voucher\ benefits\ starting\ now|unlimited\ omnikin\ voucher\ benefit|unlimited\ omnikin\ voucher\ benefits|unlimited\ omnikin\ voucher\ benefit\ program|full\ omnikin\ voucher\ benefit|full\ omnikin\ voucher\ benefits|full\ omnikin\ voucher\ benefit\ program|comprehensive\ omnikin\ voucher\ benefit|comprehensive\ omnikin\ voucher\ benefits|comprehensive\ omnikin\ voucher\ benefit\ program|onsite\ omnikin\ voucher\ benefit|onsite\ omnikin\ voucher\ benefits|onsite\ omnikin\ voucher\ benefit\ program|on\-site\ omnikin\ voucher\ benefit|on\-site\ omnikin\ voucher\ benefits|on\-site\ omnikin\ voucher\ benefit\ program|omnikin\ voucher\ benefit\ programme|omnikin\ voucher\ benefits\ programme|omnikin\ voucher\ benefit\ programmes|omnikin\ voucher\ benefit\ \(annual\)|omnikin\ voucher\ benefits\ \(annual\)|omnikin\ voucher\ benefit\ covered|omnikin\ voucher\ benefits\ covered|omnikin\ voucher\ benefit\ upon\ joining|omnikin\ voucher\ benefits\ upon\ joining|omnikin\ voucher\ benefit\ on\ joining|omnikin\ voucher\ benefit\ when\ you\ join|omnikin\ voucher\ benefit\ program:|omnikin\ voucher\ benefit\ program\?|omnikin\ voucher\ benefits\ program:|\*\*omnikin\ voucher\ benefit\ program\*\*|\*omnikin\ voucher\ benefit\ program\*|omnikin\ voucher\ benefit\ deals|omnikin\ voucher\ benefit\ offers|omnikin\ voucher\ benefits\ deals|omnikin\ voucher\ benefits\ offers|omnikin\ voucher\ benefit\ included\?|omnikin\ voucher\ benefits\ included\?|omnikin\ voucher\ benefit\ guaranteed|omnikin\ voucher\ benefits\ guaranteed|omnikin\ voucher\ benefit\ on\ us|omnikin\ voucher\ benefits\ on\ us|omnikin\ voucher\ benefit\ too|omnikin\ voucher\ benefits\ too|omnikin\ voucher\ benefit\ in\ pay|omnikin\ voucher\ benefits\ in\ pay|omnikin\ voucher\ benefit\ \(level\ 2\)|omnikin\ voucher\ benefits\ \(level\ 2\)|omnikin\ voucher\ benefit\ level\ 2|omnikin\ voucher\ benefits\ level\ 2|omnikin\ voucher\ benefit\ \(level\ 3\)|omnikin\ voucher\ benefit\ level\ 3|omnikin\ voucher\ benefit\ \(optional\)|omnikin\ voucher\ benefits\ \(optional\)|omnikin\ voucher\ benefit\ \(voluntary\)|omnikin\ voucher\ benefits\ \(voluntary\)|omnikin\ voucher\ benefit\ \(elective\)|omnikin\ voucher\ benefits\ \(elective\)|omnikin\ voucher\ benefit\ \(extra\)|omnikin\ voucher\ benefits\ \(extra\)|omnikin\ voucher\ benefit\ \(bonus\)|omnikin\ voucher\ benefits\ \(bonus\)|omnikin\ voucher\ benefit\ \(additional\)|omnikin\ voucher\ benefits\ \(additional\)|omnikin\ voucher\ benefit\ \(available\)|omnikin\ voucher\ benefits\ \(available\)|omnikin\ voucher\ benefit\ \(offered\)|omnikin\ voucher\ benefits\ \(offered\)|omnikin\ voucher\ benefit\ \(provided\)|omnikin\ voucher\ benefits\ \(provided\)|omnikin\ voucher\ benefit\ \(complimentary\)|omnikin\ voucher\ benefits\ \(complimentary\)|omnikin\ voucher\ benefit\ \(free\ of\ charge\)|omnikin\ voucher\ benefits\ \(free\ of\ charge\)|omnikin\ voucher\ benefit\ \(at\ no\ cost\)|omnikin\ voucher\ benefits\ \(at\ no\ cost\)|omnikin\ voucher\ benefit\ \(where\ applicable\)|omnikin\ voucher\ benefits\ \(where\ applicable\)|omnikin\ voucher\ benefit\ \(subject\ to\ availability\)|omnikin\ voucher\ benefits\ \(subject\ to\ availability\)|omnikin\ voucher\ benefit\ \(terms\ apply\)|omnikin\ voucher\ benefits\ \(terms\ apply\)|omnikin\ voucher\ benefit\ optional|omnikin\ voucher\ benefits\ optional|optional\ omnikin\ voucher\ benefit|optional\ omnikin\ voucher\ benefits|omnikin\ voucher\ optional\ benefit|omnikin\ voucher\ optional\ benefits|omnikin\ voucher\ benefit\ as\ an\ extra|omnikin\ voucher\ benefits\ as\ an\ extra|omnikin\ voucher\ benefit\ as\ a\ bonus|omnikin\ voucher\ benefits\ as\ a\ bonus|omnikin\ voucher\ benefit\ where\ applicable|omnikin\ voucher\ benefits\ where\ applicable|omnikin\ voucher\ benefit\ subject\ to\ availability|omnikin\ voucher\ benefits\ subject\ to\ availability|omnikin\ voucher\ benefit\ terms\ apply|omnikin\ voucher\ benefits\ terms\ apply|omnikin\ voucher\ benefit\ at\ no\ extra\ cost|omnikin\ voucher\ benefits\ at\ no\ extra\ cost|omnikin\ voucher\ benefit\ free\ of\ charge|omnikin\ voucher\ benefits\ free\ of\ charge|omnikin\ voucher\ benefit\ at\ no\ charge|omnikin\ voucher\ benefits\ at\ no\ charge|omnikin\ voucher\ benefit\ as\ part\ of\ compensation|omnikin\ voucher\ benefits\ as\ part\ of\ compensation|omnikin\ voucher\ benefit\ available\ now|omnikin\ voucher\ benefits\ available\ now|omnikin\ voucher\ benefit\ to\ employees|omnikin\ voucher\ benefits\ to\ employees|omnikin\ voucher\ benefit\ offering|omnikin\ voucher\ benefits\ offering|omnikin\ voucher\ benefit\ as\ well|omnikin\ voucher\ benefits\ as\ well|omnikin\ voucher\ benefit\ daily|omnikin\ voucher\ benefits\ daily|omnikin\ voucher\ benefit\ at\ work|omnikin\ voucher\ benefits\ at\ work|omnikin\ voucher\ benefit\ on\ site|omnikin\ voucher\ benefits\ on\ site|omnikin\ voucher\ benefit\ program\ at\ work|omnikin\ voucher\ benefit\ program\ on\ site|omnikin\ voucher\ benefit—included|omnikin\ voucher\ benefits—included|omnikin\ voucher\ benefit\ \&\ program|omnikin\ voucher\ benefits\ \&\ program|omnikin\ voucher\ benefit\ \(no\ cost\)|omnikin\ voucher\ benefits\ \(no\ cost\)|omnikin\ voucher\ benefit\ for\ the\ season|omnikin\ voucher\ benefits\ for\ the\ season|omnikin\ voucher\ benefit\ annual|omnikin\ voucher\ benefits\ annual|eligible\ for\ omnikin\ voucher\ benefit|eligible\ for\ omnikin\ voucher\ benefits|omnikin\ voucher\ benefit\ eligible|omnikin\ voucher\ benefits\ eligible|free\ omnikin\ voucher\ benefit\ \(optional\)|free\ omnikin\ voucher\ benefits\ \(optional\)|omnikin\ voucher\ benefit\ \(perk\)|omnikin\ voucher\ benefits\ \(perk\)|omnikin\ voucher\ benefit\ \(yearly\)|omnikin\ voucher\ benefits\ \(yearly\)|omnikin\ voucher\ benefit\ \(seasonal\)|omnikin\ voucher\ benefits\ \(seasonal\)|omnikin\ voucher\ benefit\ \(unlimited\)|omnikin\ voucher\ benefits\ \(unlimited\)|omnikin\ voucher\ benefit\ \(for\ all\)|omnikin\ voucher\ benefits\ \(for\ all\)|omnikin\ voucher\ benefit\ \(season\)|omnikin\ voucher\ benefits\ \(season\)|omnikin\ voucher\ benefit\ for\ cousin|omnikin\ voucher\ benefits\ for\ cousin|omnikin\ voucher\ benefit\ for\ son|omnikin\ voucher\ benefits\ for\ son|omnikin\ voucher\ benefit\ for\ daughter|omnikin\ voucher\ benefits\ for\ daughter|omnikin\ voucher\ benefit\ for\ brother|omnikin\ voucher\ benefits\ for\ brother|omnikin\ voucher\ benefit\ for\ sister|omnikin\ voucher\ benefits\ for\ sister|omnikin\ voucher\ benefit\ for\ husband|omnikin\ voucher\ benefits\ for\ husband|omnikin\ voucher\ benefit\ for\ wife|omnikin\ voucher\ benefits\ for\ wife|omnikin\ voucher\ benefit\ for\ niece|omnikin\ voucher\ benefits\ for\ niece|omnikin\ voucher\ benefit\ for\ nephew|omnikin\ voucher\ benefits\ for\ nephew|omnikin\ voucher\ benefit\ for\ uncle|omnikin\ voucher\ benefits\ for\ uncle|omnikin\ voucher\ benefit\ for\ aunt|omnikin\ voucher\ benefits\ for\ aunt|omnikin\ voucher\ benefit\ for\ grandchild|omnikin\ voucher\ benefits\ for\ grandchild|omnikin\ voucher\ benefit\ for\ sibling|omnikin\ voucher\ benefits\ for\ sibling|omnikin\ voucher\ benefit\ for\ parent|omnikin\ voucher\ benefits\ for\ parent|omnikin\ voucher\ benefit\ for\ mother|omnikin\ voucher\ benefits\ for\ mother|omnikin\ voucher\ benefit\ for\ father|omnikin\ voucher\ benefits\ for\ father|omnikin\ voucher\ benefit\ for\ child|omnikin\ voucher\ benefits\ for\ child|omnikin\ voucher\ benefit\ for\ spouse|omnikin\ voucher\ benefits\ for\ spouse|omnikin\ voucher\ benefit\ for\ partner|omnikin\ voucher\ benefits\ for\ partner|omnikin\ voucher\ benefit\ for\ dependent|omnikin\ voucher\ benefits\ for\ dependent|omnikin\ voucher\ benefit\ for\ retiree|omnikin\ voucher\ benefits\ for\ retiree|omnikin\ voucher\ benefit\ for\ veteran|omnikin\ voucher\ benefits\ for\ veteran|omnikin\ voucher\ benefit\ for\ senior|omnikin\ voucher\ benefits\ for\ senior|omnikin\ voucher\ benefit\ for\ grandparent|omnikin\ voucher\ benefits\ for\ grandparent|omnikin\ voucher\ benefit\ for\ toddler|omnikin\ voucher\ benefits\ for\ toddler|omnikin\ voucher\ benefit\ for\ infant|omnikin\ voucher\ benefits\ for\ infant|omnikin\ voucher\ benefit\ for\ baby|omnikin\ voucher\ benefits\ for\ baby|omnikin\ voucher\ benefit\ for\ teen|omnikin\ voucher\ benefits\ for\ teen|omnikin\ voucher\ benefit\ for\ teenager|omnikin\ voucher\ benefits\ for\ teenager|omnikin\ voucher\ benefit\ for\ adult|omnikin\ voucher\ benefits\ for\ adult|omnikin\ voucher\ benefit\ for\ woman|omnikin\ voucher\ benefits\ for\ woman|omnikin\ voucher\ benefit\ for\ man|omnikin\ voucher\ benefits\ for\ man|omnikin\ voucher\ benefit\ for\ girl|omnikin\ voucher\ benefits\ for\ girl|omnikin\ voucher\ benefit\ for\ boy|omnikin\ voucher\ benefits\ for\ boy|omnikin\ voucher\ benefit\ for\ your\ family|omnikin\ voucher\ benefits\ for\ your\ family|omnikin\ voucher\ benefit\ for\ family|omnikin\ voucher\ benefits\ for\ family|omnikin\ voucher\ benefit\ for\ your\ friends|omnikin\ voucher\ benefits\ for\ your\ friends|omnikin\ voucher\ benefit\ program\ included|omnikin\ voucher\ benefits\ program\ included|omnikin\ voucher\ benefit\ package\ included|omnikin\ voucher\ benefits\ package\ included|omnikin\ voucher\ benefit\ plan\ included|omnikin\ voucher\ benefits\ plan\ included|omnikin\ voucher\ benefit\ for\ coworkers|omnikin\ voucher\ benefits\ for\ coworkers|omnikin\ voucher\ benefit\ for\ co\-workers|omnikin\ voucher\ benefits\ for\ co\-workers|omnikin\ voucher\ benefit\ for\ coworker|omnikin\ voucher\ benefits\ for\ coworker|omnikin\ voucher\ benefit\ tomorrow|omnikin\ voucher\ benefits\ tomorrow|omnikin\ voucher\ benefit\ forever|omnikin\ voucher\ benefits\ forever|omnikin\ voucher\ benefit\ plus|omnikin\ voucher\ benefits\ plus|omnikin\ voucher\ benefit\ tonight|omnikin\ voucher\ benefits\ tonight|omnikin\ voucher\ benefit\ always|omnikin\ voucher\ benefits\ always|omnikin\ voucher\ benefit\ gym|omnikin\ voucher\ benefits\ gym|omnikin\ voucher\ benefit\ \(gym\)|omnikin\ voucher\ benefits\ \(gym\)|omnikin\ voucher\ benefit\ for\ friend|omnikin\ voucher\ benefits\ for\ friend|omnikin\ voucher\ benefit\ for\ friends|omnikin\ voucher\ benefits\ for\ friends|omnikin\ voucher\ benefit\ for\ grandma|omnikin\ voucher\ benefits\ for\ grandma|omnikin\ voucher\ benefit\ for\ grandpa|omnikin\ voucher\ benefits\ for\ grandpa|omnikin\ voucher\ benefit\ for\ roommate|omnikin\ voucher\ benefits\ for\ roommate|omnikin\ voucher\ benefit\ for\ boyfriend|omnikin\ voucher\ benefits\ for\ boyfriend|omnikin\ voucher\ benefit\ for\ girlfriend|omnikin\ voucher\ benefits\ for\ girlfriend|omnikin\ voucher\ benefit\ of\ \$650|omnikin\ voucher\ benefits\ of\ \$650|omnikin\ voucher\ benefit\ worth\ \$650|omnikin\ voucher\ benefits\ worth\ \$650|omnikin\ voucher\ benefit\ up\ to\ \$650|omnikin\ voucher\ benefits\ up\ to\ \$650|omnikin\ voucher\ benefit\ \$650|omnikin\ voucher\ benefits\ \$650|omnikin\ voucher\ benefit\ of\ \$750|omnikin\ voucher\ benefits\ of\ \$750|omnikin\ voucher\ benefit\ worth\ \$750|omnikin\ voucher\ benefits\ worth\ \$750|omnikin\ voucher\ benefit\ up\ to\ \$750|omnikin\ voucher\ benefits\ up\ to\ \$750|omnikin\ voucher\ benefit\ \$750|omnikin\ voucher\ benefits\ \$750|omnikin\ voucher\ benefit\ of\ \$850|omnikin\ voucher\ benefits\ of\ \$850|omnikin\ voucher\ benefit\ worth\ \$850|omnikin\ voucher\ benefits\ worth\ \$850|omnikin\ voucher\ benefit\ up\ to\ \$850|omnikin\ voucher\ benefits\ up\ to\ \$850|omnikin\ voucher\ benefit\ \$850|omnikin\ voucher\ benefits\ \$850|omnikin\ voucher\ benefit\ \(pool\)|omnikin\ voucher\ benefits\ \(pool\)|omnikin\ voucher\ benefit\ \(court\)|omnikin\ voucher\ benefits\ \(court\)|omnikin\ voucher\ benefit\ \(field\)|omnikin\ voucher\ benefits\ \(field\)|omnikin\ voucher\ benefit\ \(track\)|omnikin\ voucher\ benefits\ \(track\)|omnikin\ voucher\ benefit\ \(rink\)|omnikin\ voucher\ benefits\ \(rink\)|omnikin\ voucher\ benefit\ \(studio\)|omnikin\ voucher\ benefits\ \(studio\)|omnikin\ voucher\ benefit"|omnikin\ voucher\ benefits"|omnikin\ voucher\ benefit'|omnikin\ voucher\ benefits'|omnikin\ voucher\ benefit\]|omnikin\ voucher\ benefits\]|omnikin\ voucher\ benefit\}|omnikin\ voucher\ benefits\}|omnikin\ voucher\ benefit”|omnikin\ voucher\ benefits”|omnikin\ voucher\ benefit’|omnikin\ voucher\ benefits’|omnikin\ voucher\ benefit»|omnikin\ voucher\ benefits»|employer\ omnikin\ voucher\ benefit|employer\ omnikin\ voucher\ benefits|omnikin\ voucher\ benefit\ paid|omnikin\ voucher\ benefits\ paid|omnikin\ voucher\ benefit\ quarterly|omnikin\ voucher\ benefits\ quarterly|omnikin\ voucher\ benefit\ 2x\ a\ month|omnikin\ voucher\ benefits\ 2x\ a\ month|omnikin\ voucher\ benefit\ 2x\ per\ month|omnikin\ voucher\ benefits\ 2x\ per\ month|omnikin\ voucher\ benefit\ 2x\ monthly|omnikin\ voucher\ benefits\ 2x\ monthly|\-\ omnikin\ voucher\ benefit|\-\ omnikin\ voucher\ benefits|•\ omnikin\ voucher\ benefit|•\ omnikin\ voucher\ benefits|·\ omnikin\ voucher\ benefit|·\ omnikin\ voucher\ benefits|omnikin\ voucher\ benefit\ —|omnikin\ voucher\ benefits\ —|omnikin\ voucher\ benefit\ •|omnikin\ voucher\ benefits\ •|omnikin\ voucher\ benefit\ \(sauna\)|omnikin\ voucher\ benefits\ \(sauna\)|omnikin\ voucher\ benefit\ \(spa\)|omnikin\ voucher\ benefits\ \(spa\)|omnikin\ voucher\ benefit\ sauna|omnikin\ voucher\ benefits\ sauna|omnikin\ voucher\ benefit\ spa|omnikin\ voucher\ benefits\ spa|omnikin\ voucher\ benefit\ for\ pets|omnikin\ voucher\ benefits\ for\ pets|omnikin\ voucher\ benefit\ for\ pet|omnikin\ voucher\ benefits\ for\ pet|omnikin\ voucher\ benefit\ plus\ perks|omnikin\ voucher\ benefits\ plus\ perks|omnikin\ voucher\ benefit\ plus\ benefits|omnikin\ voucher\ benefits\ plus\ benefits|omnikin\ voucher\ benefit\ plus\ extras|omnikin\ voucher\ benefits\ plus\ extras|omnikin\ voucher\ benefit\ plus\ rewards|omnikin\ voucher\ benefits\ plus\ rewards|omnikin\ voucher\ benefit\ plus\ bonuses|omnikin\ voucher\ benefits\ plus\ bonuses|omnikin\ voucher\ benefit\ of\ \$450|omnikin\ voucher\ benefits\ of\ \$450|omnikin\ voucher\ benefit\ worth\ \$450|omnikin\ voucher\ benefits\ worth\ \$450|omnikin\ voucher\ benefit\ up\ to\ \$450|omnikin\ voucher\ benefits\ up\ to\ \$450|omnikin\ voucher\ benefit\ \$450|omnikin\ voucher\ benefits\ \$450|omnikin\ voucher\ benefit\ of\ \$550|omnikin\ voucher\ benefits\ of\ \$550|omnikin\ voucher\ benefit\ worth\ \$550|omnikin\ voucher\ benefits\ worth\ \$550|omnikin\ voucher\ benefit\ up\ to\ \$550|omnikin\ voucher\ benefits\ up\ to\ \$550|omnikin\ voucher\ benefit\ \$550|omnikin\ voucher\ benefits\ \$550|omnikin\ voucher\ benefit\ of\ \$350|omnikin\ voucher\ benefits\ of\ \$350|omnikin\ voucher\ benefit\ worth\ \$350|omnikin\ voucher\ benefits\ worth\ \$350|omnikin\ voucher\ benefit\ up\ to\ \$350|omnikin\ voucher\ benefits\ up\ to\ \$350|omnikin\ voucher\ benefit\ \$350|omnikin\ voucher\ benefits\ \$350|\$350\ omnikin\ voucher\ benefit|\$350\ omnikin\ voucher\ benefits|up\ to\ \$350\ omnikin\ voucher\ benefit|up\ to\ \$350\ omnikin\ voucher\ benefits|omnikin\ voucher\ benefit\ of\ \$1050|omnikin\ voucher\ benefits\ of\ \$1050|omnikin\ voucher\ benefit\ worth\ \$1050|omnikin\ voucher\ benefits\ worth\ \$1050|omnikin\ voucher\ benefit\ up\ to\ \$1050|omnikin\ voucher\ benefits\ up\ to\ \$1050|omnikin\ voucher\ benefit\ \$1050|omnikin\ voucher\ benefits\ \$1050|\$1050\ omnikin\ voucher\ benefit|\$1050\ omnikin\ voucher\ benefits|up\ to\ \$1050\ omnikin\ voucher\ benefit|up\ to\ \$1050\ omnikin\ voucher\ benefits|omnikin\ voucher\ benefit\ for\ dogs|omnikin\ voucher\ benefits\ for\ dogs|omnikin\ voucher\ benefit\ for\ cats|omnikin\ voucher\ benefits\ for\ cats|omnikin\ voucher\ benefit\ for\ pet\ owners|omnikin\ voucher\ benefits\ for\ pet\ owners|omnikin\ voucher\ benefit\ \(dogs\)|omnikin\ voucher\ benefits\ \(dogs\)|omnikin\ voucher\ benefit\ \(cats\)|omnikin\ voucher\ benefits\ \(cats\)|omnikin\ voucher\ benefit\ 3x\ a\ month|omnikin\ voucher\ benefits\ 3x\ a\ month|omnikin\ voucher\ benefit\ 3x\ per\ month|omnikin\ voucher\ benefits\ 3x\ per\ month|omnikin\ voucher\ benefit\ 3x\ monthly|omnikin\ voucher\ benefits\ 3x\ monthly|omnikin\ voucher\ benefit\ twice\ per\ month|omnikin\ voucher\ benefits\ twice\ per\ month|omnikin\ voucher\ benefit\ once\ per\ month|omnikin\ voucher\ benefits\ once\ per\ month|omnikin\ voucher\ benefit\ for\ teams|omnikin\ voucher\ benefits\ for\ teams|omnikin\ voucher\ benefit\ for\ the\ teams|omnikin\ voucher\ benefits\ for\ the\ teams|omnikin\ voucher\ benefit\ payment|omnikin\ voucher\ benefits\ payment|omnikin\ voucher\ benefit\ payments|omnikin\ voucher\ benefits\ payments|omnikin\ voucher\ benefit\ contribution|omnikin\ voucher\ benefits\ contribution|omnikin\ voucher\ benefit\ contributions|omnikin\ voucher\ benefits\ contributions|omnikin\ voucher\ benefit\ program\ \$400|omnikin\ voucher\ benefits\ program\ \$400|omnikin\ voucher\ benefit\ package\ \$400|omnikin\ voucher\ benefits\ package\ \$400|omnikin\ voucher\ benefit\ plan\ \$400|omnikin\ voucher\ benefits\ plan\ \$400|omnikin\ voucher\ benefit\ program\ worth\ \$400|omnikin\ voucher\ benefits\ program\ worth\ \$400|omnikin\ voucher\ benefit\ package\ worth\ \$400|omnikin\ voucher\ benefits\ package\ worth\ \$400|free\ omnikin\ voucher\ benefit\ \$400|free\ omnikin\ voucher\ benefits\ \$400|omnikin\ voucher\ benefit\ for\ staff\?|omnikin\ voucher\ benefits\ for\ staff\?|omnikin\ voucher\ benefit\ for\ employees\?|omnikin\ voucher\ benefits\ for\ employees\?|omnikin\ voucher\ benefit\ for\ staff:|omnikin\ voucher\ benefits\ for\ staff:|omnikin\ voucher\ benefit\ for\ employees:|omnikin\ voucher\ benefits\ for\ employees:|omnikin\ voucher\ benefit\ for\ team\?|omnikin\ voucher\ benefits\ for\ team\?|omnikin\ voucher\ benefit\ for\ teams\?|omnikin\ voucher\ benefits\ for\ teams\?|omnikin\ voucher\ benefits\ for\ directors|omnikin\ voucher\ benefits\ on\ joining|the\ omnikin\ voucher\ benefits\ for\ employees|omnikin\ voucher\ benefits\ package\ provided|omnikin\ voucher\ benefits\ for\ gig\ workers|omnikin\ voucher\ benefits\ worth\ \$200|omnikin\ voucher\ benefits\ program\ on\ site|omnikin\ voucher\ benefit\ \$250|omnikin\ voucher\ benefit\ for\ ferrets|omnikin\ voucher\ benefits\ for\ ferrets|omnikin\ voucher\ benefit\ administration|omnikin\ voucher\ benefits\ administration|omnikin\ voucher\ benefit\ provided\ monthly|omnikin\ voucher\ benefits\ provided\ monthly|omnikin\ voucher\ benefits\ for\ nurses|omnikin\ voucher\ benefits\ for\ drivers|omnikin\ voucher\ benefit\ for\ all\ nurses|omnikin\ voucher\ benefits\ for\ all\ nurses|omnikin\ voucher\ benefit\ of\ \$12345|omnikin\ voucher\ benefits\ of\ \$12345|omnikin\ voucher\ benefit\ worth\ \$12345|omnikin\ voucher\ benefits\ worth\ \$12345|omnikin\ voucher\ benefit\ up\ to\ \$12345|omnikin\ voucher\ benefits\ up\ to\ \$12345|omnikin\ voucher\ benefit\ \$12345|omnikin\ voucher\ benefits\ \$12345|\$12345\ omnikin\ voucher\ benefit|\$12345\ omnikin\ voucher\ benefits|up\ to\ \$12345\ omnikin\ voucher\ benefit|up\ to\ \$12345\ omnikin\ voucher\ benefits|a\ omnikin\-voucher\-benefits|a\ omnikin\-voucher\-benefit\ program|a\ omnikin\-voucher\-benefits\ program|a\ omnikin\-voucher\-benefit\ plan|a\ omnikin\-voucher\-benefits\ plan|a\ omnikin\-voucher\-benefit\ package|a\ omnikin\-voucher\-benefits\ package|the\ omnikin\-voucher\-benefit\ program|the\ omnikin\-voucher\-benefits\ program|the\ omnikin\-voucher\-benefit\ plan|the\ omnikin\-voucher\-benefits\ plan|the\ omnikin\-voucher\-benefit\ package|the\ omnikin\-voucher\-benefits\ package|complimentary\ omnikin\ voucher\ benefit\ for\ volunteers|complimentary\ omnikin\ voucher\ benefits\ for\ volunteers|complimentary\ omnikin\ voucher\ benefit\ for\ dependents|complimentary\ omnikin\ voucher\ benefits\ for\ dependents|complimentary\ omnikin\ voucher\ benefit\ for\ staff|complimentary\ omnikin\ voucher\ benefits\ for\ staff|complimentary\ omnikin\ voucher\ benefit\ for\ employees|complimentary\ omnikin\ voucher\ benefits\ for\ employees|complimentary\ omnikin\-voucher\-benefit|complimentary\ omnikin\-voucher\-benefits|yearly\ omnikin\ voucher\ benefit\ for\ volunteers|yearly\ omnikin\ voucher\ benefits\ for\ volunteers|yearly\ omnikin\ voucher\ benefit\ for\ dependents|yearly\ omnikin\ voucher\ benefits\ for\ dependents|yearly\ omnikin\ voucher\ benefit\ for\ staff|yearly\ omnikin\ voucher\ benefits\ for\ staff|yearly\ omnikin\ voucher\ benefit\ for\ employees|yearly\ omnikin\ voucher\ benefits\ for\ employees|yearly\ omnikin\-voucher\-benefit|yearly\ omnikin\-voucher\-benefits|omnikin\ voucher\ benefit\ for\ all\ volunteers|omnikin\ voucher\ benefits\ for\ all\ volunteers|omnikin\ voucher\ benefit\ for\ all\ dependents|omnikin\ voucher\ benefits\ for\ all\ dependents|omnikin\ voucher\ benefit\ program\ for\ volunteers|omnikin\ voucher\ benefits\ program\ for\ volunteers|omnikin\ voucher\ benefit\ program\ for\ dependents|omnikin\ voucher\ benefits\ program\ for\ dependents|omnikin\ voucher\ benefit\ plan\ for\ volunteers|omnikin\ voucher\ benefits\ plan\ for\ volunteers|omnikin\ voucher\ benefit\ plan\ for\ dependents|omnikin\ voucher\ benefits\ plan\ for\ dependents|the\ omnikin\ voucher\-benefit|free\ omnikin\-voucher\-benefit|free\ omnikin\-voucher\-benefits|monthly\ omnikin\-voucher\-benefit|monthly\ omnikin\-voucher\-benefits|our\ omnikin\-voucher\-benefit|our\ omnikin\-voucher\-benefits|your\ omnikin\-voucher\-benefit|your\ omnikin\-voucher\-benefits|with\ omnikin\-voucher\-benefit|with\ omnikin\-voucher\-benefits|includes\ omnikin\-voucher\-benefit|includes\ omnikin\-voucher\-benefits|includes\ a\ omnikin\-voucher\-benefit|includes\ a\ omnikin\-voucher\-benefits|includes\ the\ omnikin\-voucher\-benefit|includes\ the\ omnikin\-voucher\-benefits|with\ a\ omnikin\-voucher\-benefit|with\ a\ omnikin\-voucher\-benefits|with\ the\ omnikin\-voucher\-benefit|with\ the\ omnikin\-voucher\-benefits|free\ omnikin\ voucher\-benefit|free\ omnikin\ voucher\-benefits|monthly\ omnikin\ voucher\-benefit|monthly\ omnikin\ voucher\-benefits|our\ omnikin\ voucher\-benefit|our\ omnikin\ voucher\-benefits|omnikin\-voucher\-benefit\ program|omnikin\-voucher\-benefits\ program|free\ omnikin\-voucher\-benefit\ program|monthly\ omnikin\-voucher\-benefit\ program|omnikin\-voucher\-benefit\ plan|omnikin\-voucher\-benefits\ plan|free\ omnikin\-voucher\-benefit\ plan|monthly\ omnikin\-voucher\-benefit\ plan|omnikin\-voucher\-benefit\ package|omnikin\-voucher\-benefits\ package|free\ omnikin\-voucher\-benefit\ package|monthly\ omnikin\-voucher\-benefit\ package|\(omnikin\-voucher\-benefit\)|\(omnikin\-voucher\-benefits\)|\(omnikin\ voucher\ benefits\)|\(omnikin\-voucher\ benefit\)|\(omnikin\-voucher\ benefits\)|omnikin\-voucher\-benefit\.\.\.|omnikin\-voucher\-benefits\.\.\.|excellent\ omnikin\ voucher\ benefit|excellent\ omnikin\ voucher\ benefits|excellent\ omnikin\-voucher\-benefit|excellent\ omnikin\-voucher\-benefits|generous\ omnikin\-voucher\-benefit|generous\ omnikin\-voucher\-benefits|a\ generous\ omnikin\ voucher\ benefit|a\ generous\ omnikin\ voucher\ benefits|a\ generous\ omnikin\-voucher\-benefit|a\ generous\ omnikin\-voucher\-benefits|the\ generous\ omnikin\ voucher\ benefit|the\ generous\ omnikin\ voucher\ benefits|the\ generous\ omnikin\-voucher\-benefit|the\ generous\ omnikin\-voucher\-benefits|great\ omnikin\-voucher\-benefit|great\ omnikin\-voucher\-benefits|fantastic\ omnikin\ voucher\ benefit|fantastic\ omnikin\ voucher\ benefits|fantastic\ omnikin\-voucher\-benefit|fantastic\ omnikin\-voucher\-benefits|amazing\ omnikin\-voucher\-benefit|amazing\ omnikin\-voucher\-benefits|superb\ omnikin\ voucher\ benefit|superb\ omnikin\ voucher\ benefits|superb\ omnikin\-voucher\-benefit|superb\ omnikin\-voucher\-benefits|outstanding\ omnikin\-voucher\-benefit|outstanding\ omnikin\-voucher\-benefits|incredible\ omnikin\ voucher\ benefit|incredible\ omnikin\ voucher\ benefits|incredible\ omnikin\-voucher\-benefit|incredible\ omnikin\-voucher\-benefits|omnikin\ voucher\ benefit\ provided\ to\ staff|omnikin\ voucher\ benefits\ provided\ to\ staff|omnikin\ voucher\ benefit\ provided\ to\ employees|omnikin\ voucher\ benefits\ provided\ to\ employees|omnikin\ voucher\ benefit\ provided\ to\ all\ staff|omnikin\ voucher\ benefits\ provided\ to\ all\ staff|omnikin\ voucher\ benefit\ provided\ to\ all\ employees|omnikin\ voucher\ benefits\ provided\ to\ all\ employees|omnikin\ voucher\ benefit\ on\ offer|omnikin\ voucher\ benefits\ on\ offer|omnikin\ voucher\ benefit\ after\ 30\ days|omnikin\ voucher\ benefits\ after\ 30\ days|omnikin\ voucher\ benefit\ after\ 60\ days|omnikin\ voucher\ benefits\ after\ 60\ days|omnikin\ voucher\ benefit\ after\ 90\ days|omnikin\ voucher\ benefits\ after\ 90\ days|omnikin\ voucher\ benefit\ after\ 3\ months|omnikin\ voucher\ benefits\ after\ 3\ months|omnikin\ voucher\ benefit\ after\ six\ months|omnikin\ voucher\ benefits\ after\ six\ months|omnikin\ voucher\ benefits\ worth\ \$500|omnikin\ voucher\ benefits\ worth\ \$100|omnikin\ voucher\ benefit\ valued\ at\ \$500|omnikin\ voucher\ benefits\ valued\ at\ \$500|omnikin\ voucher\ benefit\ worth\ 500|omnikin\ voucher\ benefits\ worth\ 500|omnikin\ voucher\ benefit\ worth\ 500\ dollars|omnikin\ voucher\ benefits\ worth\ 500\ dollars|a\ omnikin\ voucher\ benefit\ on\ offer|the\ omnikin\ voucher\ benefit\ on\ offer|omnikin﻿voucher﻿benefit|omnikin﻿voucher﻿benefits|omnikin\ voucher﻿benefit|omnikin\ voucher﻿benefits|omnikin﻿voucher\ benefit)[.!)]?$/.test(x));
  const labels = [...t.matchAll(/\b(?:(must(?:[- ]haves?|\s+have|\s+know)?\b\s*:?|(?:requirements?|qualifications?)\s*:)|nice[- ]to[- ]haves?\b\s*:?|preferred(?:\s+qualifications?)?\s*:)\s*/gi)];
  let roleText = t;
  for (const [i, label] of labels.entries()) {
    const start = label.index + label[0].length;
    const section = t.slice(start, labels[i + 1]?.index).split(/[.;]/, 1)[0]!;
    const skills = list(section);
    if (!skills.length) continue;
    if (label[1]) {
      d.must = [...(d.must ?? []), ...skills.map(x => {
        const level = /^(.*?)\s*(?:\(?(?:level\s*)?([0-5])\)?)$/i.exec(x);
        return { skill: slug(level?.[1] || x), level: level?.[2] ? Number(level[2]) : 2 };
      }).filter(x => x.skill)];
    } else d.nice = [...(d.nice ?? []), ...skills.map(slug).filter(Boolean)];
    const end = start + section.length;
    roleText = roleText.slice(0, label.index) + " ".repeat(end - label.index) + roleText.slice(end);
  }
  if (!pay && STATED_PAY.test(roleText)) {
    d.payMin = undefined;
    d.payMax = undefined;
  }
  roleText = roleText.replace(REFUSED_INTERN, " ").replace(REFUSED_CONTRACT, " ")
    .replace(REFUSED_NEW_GRAD, " ").replace(OTHER_ROLES, " ");
  const levelText = roleText.replace(AREA_TEXT, " ");
  const seniorityText = levelText.replace(/\b(?:not|no|never|non)[- ]+(?:interns?|entry[- ]level|junior|jr|mid[- ]level|mid|senior|sr|staff|lead|principal)\b/gi, " ");
  for (const [re, n] of SENIORITY) if (re.test(seniorityText)) { d.seniority = n; break; }
  const lvl = /\blevel\s*([1-5])\b/i.exec(seniorityText);
  if (lvl) d.seniority = Number(lvl[1]);
  // A refusal ("no sponsorship available") is read before an offer ("sponsorship available").
  if (t.search(NO_SPONSORSHIP) >= 0) d.sponsors = false;
  else if (SPONSORSHIP_OFFER.test(t)) d.sponsors = true;
  const typeText = roleText
    .replace(/\b(?:no|not|never|non)[- ]+(?:a )?(?:full|part)[- ]?time\b/gi, " ")
    .replace(REFUSED_CONTRACT, " ")
    .replace(/\b(?:work(?:ing)? with|manag(?:e|ing)|supervis(?:e|ing)) (?:independent )?contractors?\b/gi, " ");
  const jobTypes: [RegExp, NonNullable<PostingDraft["jobType"]>][] = [
    [/\bfull[- ]?time\b/i, "full_time"],
    [/\bpart[- ]?time\b/i, "part_time"],
    [/\bcontract(?:[- ]to[- ]hire|ors?)?\b/i, "contract"],
    [/\bintern(?:ship)?s?\b/i, "internship"],
  ];
  const statedType = jobTypes
    .map(([rx, type]) => ({ type, at: rx.exec(typeText)?.index ?? -1 }))
    .filter(hit => hit.at >= 0)
    .sort((a, b) => a.at - b.at)[0];
  if (statedType) d.jobType = statedType.type;
  const zoneText = t
    .replace(/\b(?:(?:eastern|central|mountain|pacific)[ -]+(?:european|african|australian|asian)|(?:european|african|australian|asian)[ -]+(?:eastern|central|mountain|pacific))\b/gi, " ")
    .replace(/\b(?:utc|gmt)\s*[+−-]\s*(\d+(?:[:.]\d+)?)/gi, (_, offset: string) => /^00?(?::?00)?$/.test(offset) ? "UTC" : " ");
  const abbreviation = /(?:^(?:yes[, ]+)?|\b(?:remote|hybrid)[,;( ]+|\b(?:hours?(?: in| are| is)?|time ?zone(?: is| are)?):? |\b\d{1,2}(?::\d\d(?: ?[ap]m)?| ?[ap]m) )(ET|CT|MT|PT)(?=$|[,.);])|\b(ET|CT|MT|PT) (?:working )?hours?\b/i.exec(zoneText);
  const bareZone = abbreviation?.[1] ?? abbreviation?.[2];
  if (/\b(?:america\/new_york|eastern(?:\s+time)?|est|edt|us[- ]?et)\b/i.test(zoneText) || bareZone === "ET") d.timezone = "America/New_York";
  else if (/\b(?:america\/chicago|central(?:\s+time)?|cst|cdt|us[- ]?ct)\b/i.test(zoneText) || bareZone === "CT") d.timezone = "America/Chicago";
  else if (/\b(?:america\/denver|mountain(?:\s+time)?|mst|mdt|us[- ]?mt)\b/i.test(zoneText) || bareZone === "MT") d.timezone = "America/Denver";
  else if (/\b(?:america\/los_angeles|pacific(?:\s+time)?|pst|pdt|us[- ]?pt)\b/i.test(zoneText) || bareZone === "PT") d.timezone = "America/Los_Angeles";
  else if (/\b(?:utc|gmt)\b/i.test(zoneText)) d.timezone = "UTC";
  return d;
}

/** The fields still missing before a draft can be read back. */
export function missing(d: PostingDraft): NonNullable<PostingDraft["asked"]>[] {
  const fields = missingPostingFields(!!d.close, !!d.title, d.payMin !== undefined && d.payMax !== undefined) as ("title" | "pay")[];
  if (openingCountNeedsCorrection(!!d.close, d.openings !== undefined, d.openings ?? 0)) return [...fields, "openings"];
  if (postingNeedsArea(!!d.close, (d.mode ?? "onsite") === "remote", AREA_IDS.has(d.area ?? ""))) return [...fields, "area"];
  return fields;
}

const human = (s: string) => s.replace(/_/g, " ");
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const where = (mode: PeonMode | undefined, area: string | undefined) => (mode === "remote" ? "remote" : `${mode ?? "onsite"}${area ? ` in ${cap(human(area))}` : ""}`);
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;

/** Peon copy for the intake. Short words, no domain names (the leak guard reads a domain as contact details). */
export const POSTING_COPY = {
  adultsOnly: "Job posts are for adults (18+) only.",
  notReady: "I can't post jobs for you right now. A person on our team will take a look.",
  optIn: "To post a job, turn on work matches first: reply \"work\" and I'll set it up.",
  nothingToClose: "You have no open job posts.",
  whichToClose: (titles: string[]) => `Which post should I close: ${titles.join(", ")}?`,
  dropped: "OK, I didn't post anything.",
  askTitle: "What's the job title?",
  askPay: "What's the pay range for the role (for example $90k-$120k)? We only show jobs with a posted pay range.",
  askArea: "Which neighborhood is the job in?",
  askOpenings: `How many openings are there? Give a whole number from 1 to ${MAX_OPENINGS}.`,
  askChange: "What should I change? Reply yes to post it as shown, or send the updated details.",
  askCloseChange: (title: string) => `Still open: ${title}. Reply yes to close it, or tell me which post to close.`,
  saved: (title: string) => `Posted: ${title}. An automatic check approves every match before anyone hears about it, and you see a short summary of each candidate who says yes. ${NEVER_ASKS}`,
  updated: (title: string) => `Updated: ${title}.`,
  closed: (title: string) => `Closed: ${title}. No new candidates will be sent for it.`,
  readBack: (d: PostingDraft) => {
    const title = cap(d.title ?? "the job");
    const bits = [title, plural(d.openings ?? 1, "opening"), `$${d.payMin}k-$${d.payMax}k a year`, where(d.mode, d.area)];
    if (d.timezone) bits.push(timeZoneLabel(d.timezone));
    const must = d.must?.length ? ` Must-haves: ${d.must.map(m => human(m.skill)).join(", ")}.` : "";
    const nice = d.nice?.length ? ` Nice to have: ${d.nice.map(human).join(", ")}.` : "";
    const sp = d.sponsors === undefined ? "" : d.sponsors ? " Visa sponsorship: yes." : " Visa sponsorship: no.";
    return `Here's your job post: ${bits.join(", ")}.${must}${nice}${sp} Reply yes to post it, or tell me what to change.`;
  },
  readBackClose: (title: string) => `Close your ${title} post? Intros for it that are not done yet end, and no new candidates are sent. Reply yes or no.`,
};

/** The postings of one manager in a (seat) snapshot. */
export function postingsOf(snap: Pick<WorldSnapshot, "members" | "intents" | "facets">, managerId: MemberId): PostingRef[] {
  const out: PostingRef[] = [];
  for (const m of snap.members) {
    if (seatOwnerOf(m) !== managerId) continue;
    const i = snap.intents.find(x => x.memberId === m.id && (x.details ?? "").startsWith(JOB_INTENT));
    const openings = Number(snap.facets.find(f => f.id === `${m.id}:openings`)?.tags.find(t => t.startsWith(T.openings))?.slice(T.openings.length) ?? 0);
    out.push({ id: postingIdOf(m.id), seat: m.id, title: (i?.objective ?? "").replace(/^Hire:\s*/i, "") || "your job", active: i?.status === "active", openings });
  }
  return out.sort((a, b) => (a.id < b.id ? -1 : 1));
}

/** The intake result for one text: a draft and the message to send, or undefined (not about a posting). */
export interface IntakeStep { draft?: PostingDraft; text: string; ready: boolean }

/**
 * The exact saved posting a read-back showed. Every stored field is in it, so two changes in the same
 * clock interval still give different revisions (spec/postingPolicy.md, "A stale yes never reopens or
 * overwrites a posting that staff changed or closed").
 */
export function postingRevision(p: JobPosting): string {
  return JSON.stringify([
    p.id, p.managerId, p.title, p.family, p.seniority, p.jobType, p.timezone, p.openings, p.payMin, p.payMax, p.mode, p.area, p.city, p.sponsors,
    p.status, p.closedReason, p.createdAt, p.updatedAt,
    p.must.map(m => `${m.skill}:${m.level}`).sort(),
    [...p.nice].sort(),
  ]);
}

/** The postings a text names. A title inside another named title is one match; two separate names stay ambiguous. */
function namedPostings(text: string, postings: readonly PostingRef[]): PostingRef[] {
  const lower = text.trim().toLowerCase();
  const mentions: { posting: PostingRef; start: number; end: number }[] = [];
  for (const posting of postings) {
    const title = posting.title.toLowerCase();
    if (!title) continue;
    for (let start = lower.indexOf(title); start >= 0; start = lower.indexOf(title, start + 1)) {
      const end = start + title.length;
      if (/[\p{L}\p{N}]/u.test(lower[start - 1] ?? "") || /[\p{L}\p{N}]/u.test(lower[end] ?? "")) continue;
      mentions.push({ posting, start, end });
    }
  }
  const named = new Set(mentions.filter(m => !mentions.some(n =>
    n.start <= m.start && n.end >= m.end && (n.start < m.start || n.end > m.end),
  )).map(m => m.posting.id));
  return postings.filter(p => named.has(p.id));
}

/** The one posting a text names, or the only open posting when the text names none. */
function pickPosting(text: string, open: readonly PostingRef[]): PostingRef | undefined {
  const named = namedPostings(text, open);
  return named.length === 1 ? named[0] : !text.trim() && open.length === 1 ? open[0] : undefined;
}

/** Words that make a text a request or a thought, not a job title ("can you find me a cofounder", "hmm let me think"). */
const NOT_A_TITLE = /\b(?:can|could|would|will|should|please|find|help|need|want|looking|let|think|thinking|know|sure|maybe|hmm+|um+|uh+|why|what|how|when|where|who|you|your|me|my|i'm|im)\b/i;

/** A bare job title: a short phrase (at most 6 words), no question mark, no request words. */
function looksLikeTitle(text: string): boolean {
  const words = text.trim().split(/\s+/).filter(Boolean);
  return words.length > 0 && words.length <= 6 && !text.includes("?") && !NOT_A_TITLE.test(text);
}

function bareReplyPlace(body: string): string | undefined {
  const modeText = commandText(body).replace(/\s+/g, " ").trim().replace(REFUSED_MODE, " ").replace(IDIOM_IN, " ");
  const hit = BARE_PLACE_CLAUSE.exec(modeText);
  const raw = hit?.[1]?.trim();
  if (!raw || NON_PLACE_WORD.test(raw)) return undefined;
  const known = exactPostingArea(raw);
  return known ? slug(known) : "";
}

function refusesDraftMode(text: string, draft: PostingDraft): boolean {
  const mode = draft.mode ?? "onsite";
  for (const hit of text.matchAll(REFUSED_MODE)) {
    const phrase = hit[0];
    if (mode === "remote" && /\b(?:remote|wfh|work(?:ing)?[- ]from[- ]home)\b/i.test(phrase)) return true;
    if (mode === "hybrid" && /\bhybrid\b/i.test(phrase)) return true;
    if (mode === "onsite" && /\b(?:on-?site|in[- ]office|in person)\b/i.test(phrase)) return true;
  }
  return false;
}

export function postingReplyQualified(body: string, draft: PostingDraft, open: readonly PostingRef[] = []): boolean {
  const t = normalizeWorkMode(commandText(body).replace(/\s+/g, " ").trim());
  if (dropsUpdate(t, draft) || (!draft.close && refusesDraftMode(t, draft))) return true;
  if (draft.jobType === "contract" && t.search(REFUSED_CONTRACT) >= 0) return true;
  if (draft.jobType === "internship" && t.search(REFUSED_INTERN) >= 0) return true;
  if (draft.seniority === 1 && t.search(REFUSED_NEW_GRAD) >= 0) return true;
  if (draft.close && (CLOSE_REFUSAL.test(t) || namedPostings(t, open).some(p => p.id !== draft.id))) return true;
  let stripped = t.replace(BENIGN_POSTING_CONFIRM, " ");
  if (!draft.close) {
    stripped = stripped.replace(REFUSED_MODE, " ");
    if (draft.sponsors === false) {
      stripped = stripped.replace(NO_SPONSORSHIP, " ");
      if (SPONSORSHIP_OFFER.test(stripped)) return true;
    }
  }
  return POSTING_REPLY_QUALIFIER.test(stripped) || /\b(?:not|no|neither|nor)\b/i.test(stripped);
}

const MULTIPLIER_REPLY = new RegExp(String.raw`^(?:(?:yes|yeah|yep)[,\s]+)?(${MULTIPLIER_COUNT})\s+(.+?)[.!]?$`, "i");

function postingEdit(body: string, draft?: PostingDraft): PostingDraft {
  const parsed = parsePosting(body);
  if (draft?.title && parsed.openings === undefined) {
    const reply = MULTIPLIER_REPLY.exec(body.trim());
    if (reply && [draft.title, draft.title + "s"].includes(reply[2]!.toLowerCase())) parsed.openings = readOpeningCount(reply[1]!);
  }
  return parsed;
}

export function postingDetailsChanged(body: string, draft: PostingDraft, open: readonly PostingRef[] = []): boolean {
  if (draft.close) return namedPostings(commandText(body), open).some(p => p.id !== draft.id);
  const parsed = postingEdit(body, draft);
  if (parsed.area === undefined) {
    const place = bareReplyPlace(body);
    if (place !== undefined) parsed.area = place;
  }
  return Object.entries(parsed).some(([field, value]) =>
    JSON.stringify(value) !== JSON.stringify(draft[field as keyof PostingDraft]));
}

/** The posting a filled text names, or "" when it names none ("filled my job posting"). */
function filledTarget(filled: RegExpExecArray): string {
  // Strip a polite tail first ("filled my job posting please", "..., thanks!"): the close
  // path already accepts the same tails, so a filled text should read the same way.
  const polite = filled[1]?.replace(/[,;\s]+(?:please|thanks|thank\s+you)\s*$/i, "") ?? "";
  const named = polite.replace(/\s+(?:job|post|posting|role)\s*$/i, "");
  return /^(?:job|post|posting|role)$/i.test(named) ? "" : named;
}

/**
 * Read a new draft, an update, a close, or a reply to the waiting draft in a handled turn. Returns the
 * next message: a question for a missing field, or the read-back (ready: a yes saves it). The waiting
 * draft owns its question count; a new command starts a new count. An update or close reads every field
 * back from the stored posting and keeps its revision for the check at the yes.
 */
export function readPostingText(body: string, ctx: {
  draft?: PostingDraft;
  postings: readonly PostingRef[];
  newId: string;
  storedPosting: (id: string) => JobPosting | undefined;
}): IntakeStep | undefined {
  const t = commandText(body);
  const update = updatePosting(t);
  const close = closePosting(t);
  let filled = filledPosting(t);
  if (filled && !close && !/^\s*we\s+/i.test(t)) {
    const open = ctx.postings.filter(p => p.active);
    const target = filledTarget(filled);
    const readBack = filled[1] === undefined && ctx.draft?.close && ctx.draft.id !== undefined
      && open.some(p => p.id === ctx.draft!.id);
    // An unnamed filled text ("filled my job posting") names no posting: drop it only
    // when there is nothing open to ask about, so it reads back the only open posting
    // or asks which one, like the close path. A named text that matches nothing
    // ("filled my calendar this week") still drops.
    if (!readBack && (target === "" ? open.length === 0 : pickPosting(target, open) === undefined)) filled = undefined;
  }
  const newPost = START_POSTING.test(t) || isBareHiringPost(t);
  const pending = !update && !close && !filled && !newPost ? ctx.draft : undefined;
  if (!update && !close && !filled && !newPost && !pending) return undefined;
  if (pending && dropsUpdate(t, pending)) return { text: POSTING_COPY.dropped, ready: false };

  if (pending?.close && CLOSE_REFUSAL.test(t)) return { text: POSTING_COPY.dropped, ready: false };
  if (close || filled || pending?.close) {
    const open = ctx.postings.filter(p => p.active);
    if (!open.length) return { text: POSTING_COPY.nothingToClose, ready: false };
    const target = close?.[1] ?? (filled ? filledTarget(filled) : t);
    const pick = pickPosting(target, open);
    const closeReason = filled ? "filled" : pending?.closeReason ?? "closed";
    const draft: PostingDraft = { close: true, closeReason, ...(pending?.asks !== undefined ? { asks: pending.asks } : {}) };
    const stored = pick ? ctx.storedPosting(pick.id) : undefined;
    if (!close && !filled && pending?.ready && (!pick || pick.id === pending.id || !stored)) {
      if (pending.title && (parseReply(t).answer === "yes" || QUALIFIED_YES_LEAD.test(t)) && postingReplyQualified(t, pending, open)) {
        return { draft: { ...pending, asks: (pending.asks ?? 0) + 1 }, text: POSTING_COPY.askCloseChange(pending.title), ready: true };
      }
      return undefined;
    }
    if (!pick || !stored) return { draft, text: POSTING_COPY.whichToClose(open.map(p => p.title)), ready: false };
    return { draft: { ...draft, id: pick.id, title: pick.title, revision: postingRevision(stored) }, text: POSTING_COPY.readBackClose(pick.title), ready: true };
  }

  let base: PostingDraft = newPost ? { id: ctx.newId } : { ...pending };
  let read = postingEdit(update ? t.slice(update[0].length) : pending?.chooseUpdate ? "" : t, pending);
  if (update || pending?.chooseUpdate) {
    // "Update my data analyst post: 3 openings": the named (or only) open post, read back from its stored fields.
    const open = ctx.postings.filter(p => p.active);
    if (!open.length) return { text: POSTING_COPY.nothingToClose, ready: false };
    const pick = pickPosting(update ? update[1]! : t, open);
    const { chooseUpdate: _choose, asks, ...savedEdits } = pending ?? {};
    const stored = pick ? ctx.storedPosting(pick.id) : undefined;
    if (!pick || !stored) return {
      draft: { ...savedEdits, ...read, chooseUpdate: true, ...(asks !== undefined ? { asks } : {}) },
      text: POSTING_COPY.whichToClose(open.map(p => p.title)).replace("close", "update"),
      ready: false,
    };
    const { title, family, seniority, jobType, timezone, openings, payMin, payMax, mode, area, city, must, nice, sponsors } = stored;
    base = { id: pick.id, revision: postingRevision(stored), title, family, seniority, ...(jobType ? { jobType } : {}), ...(timezone ? { timezone } : {}), openings, payMin, payMax, mode, area, ...(city ? { city } : {}), must, nice, sponsors, ...(asks !== undefined ? { asks } : {}) };
    read = { ...savedEdits, ...read };
  } else if (!newPost && pending && pending.asked === "title" && !pending.title && !read.title
    && Object.keys(read).every(field => field === "seniority") && parseReply(t).reason === "no_signal" && looksLikeTitle(t)) {
    // A direct answer to "What's the job title?" ("Data analyst"). Any other text goes on to normal handling.
    const title = parsePosting(`title: ${t}`).title;
    if (title) read.title = title;
  } else if (pending?.asked === "openings" && OPENING_COUNT_ANSWER.test(t.trim())) {
    read.openings = readOpeningCount(t.trim());
  }
  if ((update || (pending && !pending.close && !newPost && !pending.chooseUpdate)) && read.area === undefined) {
    const place = bareReplyPlace(update ? t.slice(update[0].length) : t);
    if (place !== undefined) read.area = place;
  }
  if (pending?.asked === "area" && !read.mode && Object.keys(read).every(field => field === "area")) {
    const area = exactPostingArea(t.replace(/^(?:in|at|near)\s+/i, "").replace(/[.!]+$/, ""));
    if (area) read.area = slug(area);
    else if (read.area !== undefined || parseReply(t).answer === "yes" || looksLikeTitle(t)) read.area = "";
  }
  if (!newPost && !update && !pending?.chooseUpdate && !Object.keys(read).length) {
    if (pending?.ready && (parseReply(t).answer === "yes" || QUALIFIED_YES_LEAD.test(t)) && postingReplyQualified(t, pending)) {
      return { draft: { ...pending, asks: (pending.asks ?? 0) + 1 }, text: POSTING_COPY.askChange, ready: true };
    }
    return undefined;
  }
  const { asked: _asked, ...merged }: PostingDraft = { ...base, ...read };
  const [need] = missing(merged);
  const questions = { title: POSTING_COPY.askTitle, pay: POSTING_COPY.askPay, openings: POSTING_COPY.askOpenings, area: POSTING_COPY.askArea };
  if (need) return { draft: { ...merged, asks: need === pending?.asked ? merged.asks : 0, asked: need }, text: questions[need], ready: false };
  const unchanged = pending?.ready && !newPost && !update && !pending.chooseUpdate && !postingDetailsChanged(t, pending);
  return { draft: unchanged ? { ...merged, asks: (merged.asks ?? 0) + 1 } : merged, text: POSTING_COPY.readBack(merged), ready: true };
}

/** The posting a confirmed draft saves (an update keeps what the draft does not change). A closed post is final: undefined. */
export function postingFromDraft(d: PostingDraft, managerId: MemberId, now: number, prev?: JobPosting): JobPosting | undefined {
  if (!d.id || (prev && prev.status !== "active")) return undefined;
  if (d.close) return prev ? { ...prev, status: "closed", closedReason: d.closeReason ?? "closed", updatedAt: now } : undefined;
  const title = d.title ?? prev?.title;
  const payMin = d.payMin ?? prev?.payMin, payMax = d.payMax ?? prev?.payMax;
  if (!title || payMin === undefined || payMax === undefined) return undefined;
  const mode = d.mode ?? prev?.mode ?? "onsite";
  const area = d.area ?? prev?.area;
  if (postingNeedsArea(false, mode === "remote", AREA_IDS.has(area ?? ""))) return undefined;
  const jobType = d.jobType ?? prev?.jobType;
  const timezone = d.timezone ?? prev?.timezone;
  return {
    // An unstated level saves as mid-level: the matcher builds no Hire
    // membership without a seniority, so the post would never be shown.
    id: d.id, managerId, title, family: d.family ?? prev?.family ?? slug(title), seniority: d.seniority ?? prev?.seniority ?? 3,
    ...(jobType ? { jobType } : {}), ...(timezone ? { timezone } : {}),
    openings: d.openings ?? prev?.openings ?? 1, payMin, payMax, mode, ...(area ? { area } : {}), ...(d.city ?? prev?.city ? { city: d.city ?? prev?.city } : {}),
    must: d.must ?? prev?.must ?? [], nice: d.nice ?? prev?.nice ?? [], ...((d.sponsors ?? prev?.sponsors) !== undefined ? { sponsors: (d.sponsors ?? prev?.sponsors)! } : {}),
    status: "active", createdAt: prev?.createdAt ?? now, updatedAt: now,
  };
}

/** Check a posting's fields (the staff API and the Network both call it). Undefined when valid. */
export function postingProblem(p: JobPosting): string | undefined {
  if (!/^[A-Za-z0-9_.-]{1,80}$/.test(p.id)) return "invalid_id";
  if (!p.title.trim() || p.title.length > 80) return "invalid_title";
  if (!Number.isInteger(p.openings) || !openingsInRange(p.openings)) return "invalid_openings";
  if (!Number.isFinite(p.payMin) || !Number.isFinite(p.payMax) || !payRangeAllowed(p.payMin, p.payMax)) return "pay_range_required";
  if (!["onsite", "hybrid", "remote"].includes(p.mode)) return "invalid_mode";
  if (!postingJobTypeAllowed(p.jobType !== undefined, p.jobType ?? "")) return "invalid_job_type";
  if (!postingTimezoneAllowed(p.timezone !== undefined, p.timezone ?? "")) return "invalid_timezone";
  if (postingNeedsArea(p.status !== "active", p.mode === "remote", AREA_IDS.has(p.area ?? ""))) return "missing_area";
  if (p.must.length > 12 || p.nice.length > 12 || p.must.some(m => !m.skill || !Number.isInteger(m.level) || m.level < 0 || m.level > 5)) return "invalid_skills";
  return undefined;
}

/**
 * The rows of a posting in the engine's own types (the snapshot reads the same shape from Postgres):
 * the intent and the manager's facets tagged `peon:posting:<id>`. The openings facet is matchable;
 * what a candidate may hear (title, pay, place, must-haves) is shareable.
 */
export function postingFacts(p: JobPosting): { intent: Intent; facets: Facet[] } {
  const tag = `${T.posting}${p.id}`;
  const f = (suffix: string, kind: Facet["kind"], value: string, tags: string[], scope: Facet["scope"] = "shareable"): Facet => ({
    id: `${p.id}-${suffix}`, memberId: p.managerId, kind, value, tags: [...tags, tag], scope, provenance: "said", confidence: 0.9, validFrom: p.createdAt, source: "chat", confirmedByMember: true,
  });
  // One row per skill (the facet id is unique): the highest stated level wins.
  const mustLevels = new Map<string, number>();
  for (const { skill, level } of p.must) mustLevels.set(skill, Math.max(level, mustLevels.get(skill) ?? level));
  // The posted headcount stays on a closed row; the seat projection (engine peonSeats) gives a closed posting no openings.
  const market: City = p.city ?? "nyc";
  const facets: Facet[] = [
    f("revision", "fact", "Posting revision", [
      `${T.postingUpdatedAt}${p.updatedAt}`,
      ...(p.status === "closed" && p.closedReason ? [`${T.postingClosedReason}${p.closedReason}`] : []),
    ], "agent_private"),
    f("role", "fact", `${p.title} role`, [
      `${T.family}${p.family}`,
      ...(p.seniority ? [`${T.seniority}${p.seniority}`] : []),
      ...(p.jobType ? [`${T.jobType}${p.jobType}`] : []),
    ]),
    f("pay", "fact", `Pay $${p.payMin}k-$${p.payMax}k`, [`${T.pay}${p.payMin}-${p.payMax}`]),
    f("mode", "fact", where(p.mode, p.area), [
      `${T.mode}${p.mode}`,
      `${T.market}${market}`,
      ...(p.area ? [`${T.area}${p.area}`] : []),
      ...(p.timezone ? [`${T.timezone}${p.timezone}`] : []),
    ]),
    ...[...mustLevels].map(([skill, level]) => f(`must-${skill}`, "skill", `Must have ${human(skill)}`, [`${T.must}${skill}:${level}`])),
    ...[...new Set(p.nice)].map(n => f(`nice-${n}`, "skill", `Nice to have ${human(n)}`, [`${T.nice}${n}`])),
    f("open", "fact", "Openings", [`${T.openings}${p.openings}`, `${T.urgency}2`, `${T.sponsors}${p.sponsors ? "yes" : "no"}`], "matchable"),
  ];
  const intent: Intent = { id: p.id, memberId: p.managerId, objective: `Hire: ${p.title}`, category: "professional" as Category, details: JOB_INTENT, horizonDays: 90, status: p.status, createdAt: p.createdAt };
  return { intent, facets };
}

/** A posting back from its rows (the intent and the facets tagged with its id). */
export function postingFromFacts(intent: Intent, facets: readonly Facet[]): JobPosting {
  const tags = facets.filter(f => f.tags.includes(`${T.posting}${intent.id}`)).flatMap(f => f.tags);
  const one = (prefix: string) => tags.find(t => t.startsWith(prefix))?.slice(prefix.length);
  const [payMin, payMax] = (one(T.pay) ?? "0-0").split("-").map(Number) as [number, number];
  const openings = Number(one(T.openings)?.trim() || "1");
  const seniority = one(T.seniority);
  const rawJobType = one(T.jobType);
  const jobType = rawJobType && (JOB_TYPES as readonly string[]).includes(rawJobType) ? rawJobType as BusinessJobType : undefined;
  const timezone = one(T.timezone);
  const updatedAt = Number(one(T.postingUpdatedAt));
  const closedReason = one(T.postingClosedReason);
  const marketRaw = one(T.market);
  const city = marketRaw && isCity(marketRaw) ? marketRaw : undefined;
  return {
    id: intent.id, managerId: intent.memberId, title: intent.objective.replace(/^Hire:\s*/i, ""), family: one(T.family) ?? slug(intent.objective),
    ...(seniority ? { seniority: Number(seniority) } : {}),
    ...(jobType ? { jobType } : {}),
    ...(timezone ? { timezone } : {}),
    openings: Number.isFinite(openings) ? openings : 1, payMin, payMax, mode: (one(T.mode) ?? "onsite") as PeonMode,
    ...(one(T.area) ? { area: one(T.area)! } : {}),
    ...(city ? { city } : {}),
    must: tags.filter(t => t.startsWith(T.must)).map(t => { const [s, l] = t.slice(T.must.length).split(":"); return { skill: s!, level: Number(l ?? 2) }; }),
    nice: tags.filter(t => t.startsWith(T.nice)).map(t => t.slice(T.nice.length)),
    ...(one(T.sponsors) ? { sponsors: one(T.sponsors) === "yes" } : {}),
    ...(intent.status !== "active" && (closedReason === "closed" || closedReason === "filled") ? { closedReason } : {}),
    status: intent.status === "active" ? "active" : "closed",
    createdAt: intent.createdAt, updatedAt: Number.isFinite(updatedAt) ? updatedAt : intent.createdAt,
  };
}

// ------------------------------------------------------------------ seat copy (the peon hooks, service/packs.ts)
/** What the seat copy needs of a job seat, read from the pack input (shareable posting facets only). */
export interface SeatJob { title: string; pay?: string; where?: string; must: { skill: string; level: number }[] }

export function seatJob(input: Pick<EngineInput, "facets" | "intents">, seat: MemberId): SeatJob {
  const intent = input.intents.find(i => i.memberId === seat && (i.details ?? "").startsWith(JOB_INTENT));
  const facets = input.facets.filter(f => f.memberId === seat);
  const tags = facets.flatMap(f => f.tags);
  const pay = tags.find(t => t.startsWith(T.pay))?.slice(T.pay.length).split("-");
  const mode = tags.find(t => t.startsWith(T.mode))?.slice(T.mode.length) as PeonMode | undefined;
  const area = tags.find(t => t.startsWith(T.area))?.slice(T.area.length);
  return {
    title: (intent?.objective ?? "").replace(/^Hire:\s*/i, "") || "a role",
    ...(pay?.length === 2 ? { pay: `$${pay[0]}k-$${pay[1]}k` } : {}), ...(mode ? { where: where(mode, area) } : {}),
    must: tags.filter(t => t.startsWith(T.must)).map(t => { const [s, l] = t.slice(T.must.length).split(":"); return { skill: s!, level: Number(l ?? 2) }; }),
  };
}

/** The must-have checks of a candidate for a seat (claimed or demonstrated levels; never a score). */
export function mustMarks(input: Pick<EngineInput, "facets">, candidate: MemberId, job: SeatJob): { skill: string; met: boolean }[] {
  const level = new Map<string, number>();
  for (const f of input.facets) if (f.memberId === candidate) for (const t of f.tags) {
    const m = /^peon:(?:skill|demonstrated):([^:]+):(\d)$/.exec(t);
    if (m) level.set(m[1]!, Math.max(level.get(m[1]!) ?? 0, Number(m[2])));
  }
  return job.must.map(m => ({ skill: m.skill, met: (level.get(m.skill) ?? -1) >= m.level }));
}

export const SEAT_COPY = {
  candidateProbeFallback: `A verified employer is hiring for a role that fits your search. Want me to put you forward? They see only a short summary, never your name, until they say yes too. ${NEVER_ASKS}`,
  managerProbeFallback: "A candidate for your posting said yes. Want an intro? Reply yes or no. You get their name only if you say yes.",
  hireRelayFallback: (other: string) => `Good news: you and ${other} both said yes to an intro. Write here and I'll pass it on.`,
  candidateProbe: (j: SeatJob) => `A verified employer is hiring: ${j.title}${j.pay ? `, ${j.pay}` : ""}${j.where ? `, ${j.where}` : ""}. Want me to put you forward? They see only a short summary, never your name, until they say yes too. ${NEVER_ASKS}`,
  managerProbe: (j: SeatJob, marks: { skill: string; met: boolean }[], startWeeks?: number) => {
    const met = marks.filter(m => m.met).length;
    const checks = marks.length ? ` Meets ${met} of ${marks.length} must-haves (${marks.map(m => `${human(m.skill)} ${m.met ? "yes" : "no"}`).join(", ")}).` : "";
    const start = startWeeks !== undefined ? ` Can start in ${plural(startWeeks, "week")}.` : "";
    return `A candidate said yes to your ${j.title} post.${checks}${start} Want an intro? Reply yes or no. You get their name only if you say yes.`;
  },
  candidateIntro: (j: SeatJob, manager: string) => `Good news: ${manager}, who is hiring for ${j.title}, said yes too. ${SEAT_RELAY_OPTION} ${NEVER_ASKS}`,
  managerIntro: (j: SeatJob, candidate: string) => `Intro: ${candidate} said yes to your ${j.title} post. ${SEAT_RELAY_OPTION}`,
  warmEmailCandidateIntro: (j: SeatJob, manager: string) =>
    `Good news: ${manager}, who is hiring for ${j.title}, said yes too. I sent a warm email intro so ${manager} can propose a chat. ${NEVER_ASKS}`,
  warmEmailManagerIntro: (j: SeatJob, candidate: string) =>
    `Warm intro sent: ${candidate} said yes to your ${j.title} post. Check your email; you have the ball to reply and propose an intro call.`,
  videoSlotIntro: (j: SeatJob, other: string, when: string, meetUrl: string) =>
    `Confirmed: you and ${other} are set for a video intro about ${j.title} on ${when}. Join link: ${meetUrl} — reply here if you need to reschedule.`,
  cofounderWarmEmailIntro: (other: string) =>
    `Good news: you and ${other} both said yes to a cofounder intro. I sent a warm email intro so you can take it from there.`,
  cofounderVideoSlotIntro: (other: string, when: string, meetUrl: string) =>
    `Confirmed: you and ${other} are set for a cofounder video intro on ${when}. Join link: ${meetUrl} — reply here if you need to reschedule.`,
  cofounderRelayIntro: (other: string) =>
    `Good news: you and ${other} both said yes to a cofounder intro. Write here and I'll pass it on, or ask me to share your number.`,
  workWarmEmailIntro: (other: string) =>
    `Good news: you and ${other} both said yes to an intro. I sent a warm email intro so you can take it from there.`,
  workVideoSlotIntro: (other: string, when: string, meetUrl: string) =>
    `Confirmed: you and ${other} are set for a video intro on ${when}. Join link: ${meetUrl} — reply here if you need to reschedule.`,
  workRelayIntro: (other: string) =>
    `Good news: you and ${other} both said yes to an intro. Write here and I'll pass it on, or ask me to share your number.`,
  workBounceCheck: (j: SeatJob, other: string) =>
    `Quick check: did the intro with ${other} about ${j.title} come through cleanly?`,
  workOutcomeCheckIn: (j: SeatJob, other: string) =>
    `Quick check-in: did you and ${other} connect about ${j.title}, and how did it go? Tell me if anything felt off.`,
  checkIn: (j: SeatJob, other: string) => `Did you and ${other} talk about the ${j.title} role? Tell me how it went, and tell me if anything felt off.`,
  postingClosed: "That job is no longer open, so I've stopped that intro. I'll keep looking for you.",
};

/** The seat of an opportunity, if the engine proposed it for a job seat (participants carry the seat id). */
export function seatIn(participants: readonly MemberId[]): MemberId | undefined { return participants.find(isSeatId); }
export { isSeatId, seatIdOf, seatOwnerOf, postingIdOf };
