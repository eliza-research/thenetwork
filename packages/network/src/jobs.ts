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
  const t = normalizeWorkMode(commandText(body).replace(/\s+/g, m => /[^\S\uFEFF]/.test(m) ? " " : m).trim()).replace(/\b(sr|jr)\.(?=\s+[a-z])/gi, "$1");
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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, m => /[^\S\uFEFF]/.test(m) ? " " : m)).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:charleston\ pass\ benefit|charleston\ pass\ benefit\ program|charleston\ pass\ provided\ benefit|charleston\ pass\ allowance\ benefit|charleston\ pass\ stipend\ benefit|charleston\ pass\ coverage\ benefit|charleston\ pass\ perk\ benefit\ program|charleston\ pass\ access\ benefit\ program|charleston\ pass\ benefit\ provided|employee\ charleston\ pass\ benefit|charleston\ pass\ benefit\ program\ provided|charleston\ pass\ benefits|charleston\ pass\ benefit\ included|charleston\ pass\ benefit\ package|includes\ charleston\ pass\ benefit|free\ charleston\ pass\ benefit|charleston\ pass\ benefit\-program|charleston\-pass\ benefit\-program|charleston\ pass\ benefit\ plan|charleston\ pass\ benefit\ offered|charleston\ pass\ benefits\ program|charleston\ pass\-benefit|charleston\-pass\ benefit|charleston\-pass\-benefit|charleston\ pass\-benefit\ program|charleston\ pass\ benefits\ package|employee\ charleston\ pass\ benefits|charleston\ pass\ benefits\ included|charleston\-pass\ benefits|charleston\ pass\ benefits\ plan|charleston\ pass\ benefits\ offered|includes\ charleston\ pass\ benefits|free\ charleston\ pass\ benefits|a\ charleston\ pass\ benefit|the\ charleston\ pass\ benefit|\(charleston\ pass\ benefit\)|charleston\ pass\ benefit\?|charleston\ pass\ benefit:|charleston–pass\ benefit|a\ charleston\ pass\ benefits|the\ charleston\ pass\ benefits|free\ charleston\ pass\ benefits\ program|includes\ charleston\ pass\ benefit\ program|free\ charleston\ pass\ benefit\ program|charleston\ pass\ benefit\ available|charleston\ pass\ benefits\ available|our\ charleston\ pass\ benefit|with\ charleston\ pass\ benefit|charleston\ pass–benefit|charleston\ pass\ benefit\ for\ employees|charleston\ pass\ benefits\ for\ employees|charleston\ pass\ benefit\ for\ staff|charleston\ pass\ benefits\ for\ staff|charleston\ pass\ benefit\ for\ all\ staff|charleston\ pass\ benefits\ for\ all\ staff|charleston—pass\ benefit|charleston\ pass—benefit|charleston—pass\ benefits|charleston\ pass—benefits|charleston–pass\ benefits|charleston\ pass–benefits|charleston\ pass\-benefits|charleston\-pass\-benefits|charleston\ pass\-benefits\ program|charleston\-pass\ benefits\ program|charleston\ pass\ benefit\ for\ all\ employees|charleston\ pass\ benefits\ for\ all\ employees|charleston\-pass\ benefit\ program|charleston\-pass\ benefit\ plan|charleston\-pass\ benefits\ plan|charleston\ pass\ benefit\ programs|charleston\ pass\ benefits\ programs|charleston\ pass\ benefits\-program|charleston–pass\ benefit\ program|charleston—pass\ benefit\ program|a\ charleston\ pass\ benefit\ program|the\ charleston\ pass\ benefit\ program|a\ charleston\ pass\ benefits\ program|charleston–pass–benefit|charleston–pass–benefits|charleston—pass—benefit|charleston\ pass\ benefit\ for\ team|charleston\ pass\ benefits\ for\ team|charleston\ pass\ benefit\ for\ the\ team|charleston\ pass\ benefits\ for\ the\ team|including\ charleston\ pass\ benefit|including\ charleston\ pass\ benefits|includes\ a\ charleston\ pass\ benefit|includes\ the\ charleston\ pass\ benefit|including\ a\ charleston\ pass\ benefit|including\ the\ charleston\ pass\ benefit|your\ charleston\ pass\ benefit|charleston\ pass\ benefit\ packages|charleston\ pass\ benefit\ plans|charleston\ pass\ benefits\ packages|charleston\ pass\ benefits\ plans|charleston\ pass\ benefit\ for\ everyone|charleston\ pass\ benefits\ for\ everyone|charleston\ pass\ benefit\ for\ members|charleston\ pass\ benefit\ for\ workers|charleston—pass—benefits|charleston\ pass\ benefit\ for\ team\ members|charleston\ pass\ benefit\ for\ colleagues|charleston\ pass\ benefits\ for\ colleagues|charleston\ pass\ benefit\ for\ teammates|charleston\ pass\ benefits\ for\ teammates|charleston\ pass\ benefits\ for\ workers|charleston\ pass\ benefit\ for\ all\ workers|charleston\ pass\ benefit\ for\ personnel|charleston\ pass\ benefits\ for\ personnel|charleston\ pass\ benefits\ for\ all\ workers|charleston\ pass\ benefits\ for\ all\ members|charleston\ pass\ benefit\ for\ all\ members|charleston\ pass\ benefit\ program\ for\ employees|charleston\ pass\ benefits\ program\ for\ employees|charleston\ pass\ benefit\ plan\ for\ staff|charleston\ pass\ benefits\ plan\ for\ staff|charleston\ pass\ benefit\ program\ for\ staff|charleston\ pass\ benefit\ plan\ for\ employees|charleston\ pass\ benefits\ program\ for\ staff|charleston\ pass\ benefits\ plan\ for\ employees|charleston\ pass\ benefit\ for\ our\ staff|charleston\ pass\ benefits\ for\ our\ staff|charleston\ pass\ benefit\ for\ our\ team|charleston\ pass\ benefits\ for\ our\ team|charleston\ pass\ benefit\ for\ our\ employees|employee\ charleston\ pass\ benefit\ program|employee\ charleston\ pass\ benefits\ program|employee\ charleston\ pass\ benefit\ plan|employees\ charleston\ pass\ benefit\ program|staff\ charleston\ pass\ benefit\ program|monthly\ charleston\ pass\ benefit|monthly\ charleston\ pass\ benefits|monthly\ charleston\ pass\ benefit\ program|monthly\ charleston\ pass\ benefits\ program|monthly\ charleston\ pass\ benefit\ plan|monthly\ charleston\ pass\ benefits\ plan|free\ charleston\ pass\ benefit\ plan|free\ charleston\ pass\ benefits\ plan|charleston\ pass\ benefit\ plan\ provided|charleston\ pass\ benefits\ plan\ provided|charleston\ pass\ benefit\ package\ provided|our\ charleston\ pass\ benefits|charleston\-pass\ benefit\ for\ staff|charleston\-pass\ benefits\ for\ staff|charleston\-pass\ benefit\ for\ employees|charleston\-pass\ benefit\ for\ team|charleston\-pass\ benefit\ for\ all\ employees|charleston\-pass\ benefit\ for\ all\ staff|charleston\ pass\ benefit\ for\ contractors|charleston\ pass\ benefits\ for\ contractors|charleston\ pass\ benefit\ scheme|charleston\ pass\ benefits\ scheme|a\ charleston\-pass\-benefit|a\ charleston\-pass\ benefit|a\ charleston\ pass\-benefit|the\ charleston\-pass\-benefit|the\ charleston\-pass\ benefits|the\ charleston\ pass\-benefits|the\ charleston\-pass\-benefits|charleston\-pass\ benefits\ programs|charleston\-pass\-benefits\ programs|charleston\ pass\-benefits\ programs|annual\ charleston\ pass\ benefit|annual\ charleston\ pass\ benefits|annual\ charleston\ pass\ benefit\ program|annual\ charleston\ pass\ benefit\ plan|charleston\ pass\ benefit\ for\ interns|charleston\ pass\ benefits\ for\ interns|charleston\ pass\ benefit\ program\ for\ interns|generous\ charleston\ pass\ benefit|generous\ charleston\ pass\ benefits|charleston\ pass\ benefit\ for\ you|charleston\ pass\ benefits\ for\ you|with\ a\ charleston\ pass\ benefit|with\ a\ charleston\ pass\ benefits|charleston\ pass\ benefit\ program\ for\ team|charleston\ pass\ benefits\ program\ for\ team|charleston\ pass\ benefit\ plan\ for\ team|charleston\ pass\ benefits\ plan\ for\ team|charleston\ pass\ benefit\ program\ for\ the\ team|charleston\ pass\ benefit\ plan\ for\ the\ team|charleston\ pass\ benefit\ program\ for\ our\ team|charleston\ pass\ benefit\ plan\ for\ our\ team|charleston\ pass\ benefit\ package\ for\ team|charleston\ pass\ benefits\ package\ for\ team|charleston\ pass\ benefit\ programs\ for\ team|charleston\ pass\ benefit\ plans\ for\ team|charleston\ pass\ benefit\ for\ new\ hires|charleston\ pass\ benefits\ for\ new\ hires|charleston\ pass\ benefit\ program\ for\ new\ hires|quarterly\ charleston\ pass\ benefit|quarterly\ charleston\ pass\ benefits|quarterly\ charleston\ pass\ benefit\ program|quarterly\ charleston\ pass\ benefit\ plan|charleston\ passs\ benefit|charleston\ passs\ benefits|charleston\ pass\ benefit\ monthly|charleston\ pass\ benefits\ monthly|wellness\ charleston\ pass\ benefit|charleston\ pass\ benefit\.\.\.|charleston\ pass\ benefit\ program\ for\ all\ employees|charleston\ pass\ benefit\ plan\ for\ all\ staff|charleston\ pass\ benefit\ package\ for\ employees|charleston\ pass\ benefit\ program\ for\ contractors|charleston\ pass\ benefit\ scheme\ for\ employees|charleston\ pass\ benefit\ for\ all\ team\ members|charleston\ pass\ benefit\ available\ for\ employees|charleston\ pass\ benefit\ included\ for\ staff|charleston\ pass\ benefit\ stipend|charleston\ pass\ benefit\ of\ \$100|charleston\ pass\ benefits\ program\ for\ all\ employees|charleston\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ charleston\ pass\ benefit|free\ monthly\ charleston\ pass\ benefits|monthly\ free\ charleston\ pass\ benefit|free\ weekly\ charleston\ pass\ benefit|free\ annual\ charleston\ pass\ benefit|free\ quarterly\ charleston\ pass\ benefit|weekly\ charleston\ pass\ benefit|weekly\ charleston\ pass\ benefits|daily\ charleston\ pass\ benefit|daily\ charleston\ pass\ benefits|generous\ charleston\ pass\ benefit\ program|generous\ charleston\ pass\ benefits\ program|generous\ charleston\ pass\ benefit\ plan|generous\ charleston\ pass\ benefit\ package|monthly\ charleston\ pass\ benefit\ package|monthly\ charleston\ pass\ benefits\ package|annual\ charleston\ pass\ benefit\ package|quarterly\ charleston\ pass\ benefit\ package|weekly\ charleston\ pass\ benefit\ package|monthly\ charleston\ pass\ stipend\ benefit|charleston\ pass\ benefit\ entitlement|charleston\ pass\ benefits\ entitlement|charleston\ pass\ benefit\ offer|charleston\ pass\ benefits\ offer|charleston\ pass\ benefit\ perk|charleston\ pass\ benefits\ perk|charleston\ pass\ benefit\ available\ for\ staff|charleston\ pass\ benefit\ \(included\)|charleston\ pass\ benefits\ \(included\)|free\ charleston\ pass\ benefit\ for\ staff|free\ charleston\ pass\ benefits\ for\ staff|free\ charleston\ pass\ benefit\ for\ employees|free\ charleston\ pass\ benefits\ for\ employees|free\ charleston\ pass\ benefit\ for\ team|free\ charleston\ pass\ benefit\ for\ all\ staff|free\ charleston\ pass\ benefit\ for\ our\ staff|free\ charleston\ pass\ benefit\ for\ our\ team|our\ charleston\ pass\ benefit\ program|our\ charleston\ pass\ benefits\ program|our\ charleston\ pass\ benefit\ plan|our\ charleston\ pass\ benefits\ plan|our\ charleston\ pass\ benefit\ package|our\ charleston\ pass\ benefits\ package|your\ charleston\ pass\ benefit\ program|your\ charleston\ pass\ benefit\ plan|charleston\ pass\ benefit\ for\ remote\ staff|charleston\ pass\ benefits\ for\ remote\ staff|charleston\ pass\ benefit\ for\ remote\ employees|charleston\ pass\ benefits\ for\ remote\ employees|charleston\ pass\ benefit\ for\ remote\ team|charleston\ pass\ benefit\ for\ remote\ workers|charleston\ pass\ benefit\ for\ remote\ team\ members|remote\ charleston\ pass\ benefit|remote\ charleston\ pass\ benefits|remote\ charleston\ pass\ benefit\ program|charleston\ pass\ benefit\ for\ hybrid\ staff|charleston\ pass\ benefit\ for\ hybrid\ employees|hybrid\ charleston\ pass\ benefit|charleston\ pass\ benefit\ for\ on\-site\ staff|staff\ charleston\ pass\ benefit|staff\ charleston\ pass\ benefits|charleston\ pass\ benefit\ schemes|charleston\ pass\ benefits\ schemes|charleston\ pass\ benefit\ of\ \$50|charleston\ pass\ benefits\ of\ \$50|charleston\ pass\ benefit\ of\ \$25|charleston\ pass\ benefit\ of\ \$200|monthly\ free\ charleston\ pass\ benefits|free\ monthly\ charleston\ pass\ benefit\ program|with\ charleston\ pass\ benefits|with\ the\ charleston\ pass\ benefit|with\ the\ charleston\ pass\ benefits|our\ charleston\ pass\ benefit\ for\ staff|our\ charleston\ pass\ benefits\ for\ staff|our\ charleston\ pass\ benefit\ for\ employees|our\ charleston\ pass\ benefit\ for\ team|your\ charleston\ pass\ benefit\ for\ staff|charleston\ pass\ benefits\ provided|charleston\ pass\ benefit\ provided\ for\ staff|weekly\ charleston\ pass\ benefit\ program|weekly\ charleston\ pass\ benefits\ program|weekly\ charleston\ pass\ benefit\ plan|daily\ charleston\ pass\ benefit\ program|charleston\ pass\ benefit\ for\ part\-timers|charleston\ pass\ benefits\ for\ part\-timers|charleston\ pass\ benefit\ for\ part\-time\ staff|charleston\ pass\ benefit\ for\ full\-time\ staff|complimentary\ charleston\ pass\ benefit|complimentary\ charleston\ pass\ benefits|charleston\ pass\ benefit\ for\ vendors|charleston\ pass\ benefits\ for\ vendors|charleston\ pass\ benefit\ onsite|charleston\ pass\ benefits\ onsite|charleston\ pass\ benefit\ on\-site|charleston\ pass\ benefit\ for\ seasonal\ staff|charleston\ pass\ benefits\ for\ seasonal\ staff|charleston\ pass\ benefit\ for\ temporary\ staff|charleston\ pass\ benefits\ for\ temporary\ staff|charleston\ pass\ benefit\ for\ contract\ staff|charleston\ pass\ benefits\ for\ contract\ staff|charleston\ pass\ benefits\ for\ on\-site\ staff|charleston\ pass\ benefits\ for\ on\-site\ employees|charleston\ pass\ benefits\ for\ hybrid\ staff|charleston\ pass\ benefits\ for\ hybrid\ employees|charleston\ pass\ benefit\ for\ hybrid\ team|charleston\ pass\ benefits\ for\ hybrid\ team|charleston\ pass\ benefits\ for\ remote\ workers|charleston\ pass\ benefit\ for\ on\-site\ team|charleston\ pass\ benefits\ for\ on\-site\ team|charleston\ pass\ benefit\ for\ on\-site\ workers|charleston\ pass\ benefits\ for\ on\-site\ workers|charleston\ pass\ benefit\ included\ for\ everyone|charleston\ pass\ benefits\ included\ for\ everyone|charleston\ pass\ benefit\ \(free\)|charleston\ pass\ benefits\ \(free\)|charleston\ pass\ benefit\ for\ seasonal\ employees|charleston\ pass\ benefit\ for\ temporary\ employees|seasonal\ charleston\ pass\ benefit|temporary\ charleston\ pass\ benefit|charleston\ pass\ benefit\ for\ seasonal\ workers|charleston\ pass\ benefits\ for\ seasonal\ workers|charleston\ pass\ benefit\ for\ contract\ workers|charleston\ pass\ benefits\ for\ contract\ workers|charleston\ pass\ benefit\ for\ hybrid\ workers|charleston\ pass\ benefits\ for\ hybrid\ workers|charleston\ pass\ benefit\ options|charleston\ pass\ benefits\ options|charleston\ pass\ benefit\ option|charleston\ pass\ benefit\ for\ volunteers|charleston\ pass\ benefits\ for\ volunteers|charleston\ pass\ benefits\?|charleston\ pass\ benefits:|charleston\ pass\ benefits\.|charleston\ pass\ benefits!|charleston\ pass\ benefits\)|charleston\ pass\ benefit\ included\ for\ all|employees\ charleston\ pass\ benefit|employees\ charleston\ pass\ benefits|a\ charleston\ pass\ benefit\ for\ employees|a\ charleston\ pass\ benefit\ for\ staff|the\ charleston\ pass\ benefit\ for\ employees|the\ charleston\ pass\ benefit\ for\ staff|charleston\ pass\ benefit\ for\ the\ whole\ team|charleston\ pass\ benefits\ for\ the\ whole\ team|charleston\ pass\ benefit\ for\ everybody|charleston\ pass\ benefits\ for\ everybody|paid\ charleston\ pass\ benefit|paid\ charleston\ pass\ benefits|charleston\ pass\ benefit\ reimbursement|charleston\ pass\ benefits\ reimbursement|charleston\ pass\ benefit\ for\ new\ staff|charleston\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ charleston\ pass\ benefit|includes\ generous\ charleston\ pass\ benefit|charleston\ pass\ benefit\ for\ new\ employees|charleston\ pass\ benefits\ for\ new\ employees|charleston\ pass\ benefit\ for\ all|charleston\ pass\ benefits\ for\ all|charleston\ pass\ benefit\ for\ the\ staff|charleston\ pass\ benefits\ for\ the\ staff|charleston\ pass\ benefit\ for\ the\ employees|charleston\ pass\ benefits\ for\ the\ employees|charleston\ pass\ benefit\ for\ people|charleston\ pass\ benefits\ for\ people|charleston\ pass\ benefit\ for\ the\ office|charleston\ pass\ benefits\ for\ the\ office|offers\ charleston\ pass\ benefit|offers\ charleston\ pass\ benefits|charleston\ pass\ benefit\ at\ no\ cost|charleston\ pass\ benefits\ at\ no\ cost|charleston\ pass\ benefit\ annually|charleston\ pass\ benefits\ annually|charleston\ pass\ benefit\ yearly|charleston\ pass\ benefits\ yearly|charleston\ pass\ benefit\ for\ staff\ members|charleston\ pass\ benefits\ for\ staff\ members|charleston\ pass\ benefit\ of\ \$75|charleston\ pass\ benefit\ of\ \$150|charleston\ pass\ benefit\ of\ \$1000|yearly\ charleston\ pass\ benefit|yearly\ charleston\ pass\ benefits|we\ offer\ a\ charleston\ pass\ benefit|we\ offer\ charleston\ pass\ benefit|charleston\ pass\ benefit\ applies|charleston\ pass\ benefits\ apply|charleston\ pass\ benefit\ eligibility|charleston\ pass\ benefits\ eligibility|charleston\ pass\ benefit\ for\ freelancers|charleston\ pass\ benefits\ for\ freelancers|charleston\ pass\ benefit\ for\ gig\ workers|charleston\ pass\ benefit\ for\ shift\ workers|charleston\ pass\ benefit\ for\ night\ staff|charleston\ pass\ benefit\ for\ weekend\ staff|charleston\ pass\ benefit\ for\ hourly\ staff|charleston\ pass\ benefit\ for\ managers|charleston\ pass\ benefit\ for\ directors|charleston\ pass\ benefit\ for\ drivers|charleston\ pass\ benefit\ for\ nurses|charleston\ pass\ benefit\ for\ trainees|charleston\ pass\ benefit\ for\ part\-time\ workers|charleston\ pass\ benefits\ for\ part\-time\ workers|charleston\ pass\ benefit\ for\ full\-time\ workers|charleston\ pass\ benefits\ for\ full\-time\ workers|charleston\ pass\ benefit\ for\ our\ contractors|charleston\ pass\ benefits\ for\ our\ contractors|charleston\ pass\ benefit\ of\ \$250|charleston\ pass\ benefit\ of\ \$300|charleston\ pass\ benefit\ worth\ \$100|charleston\ pass\ benefit\ worth\ \$500|charleston\ pass\ benefit\ up\ to\ \$100|charleston\ pass\ benefits\ up\ to\ \$100|charleston\ pass\ benefit\ \(monthly\)|charleston\ pass\ benefits\ \(monthly\)|charleston\ pass\ benefit\ \(remote\)|charleston\ pass\ benefit\ \(for\ employees\)|charleston\ pass\ benefit\ subsidy|charleston\ pass\ benefit\ discount|charleston\ pass\ benefit\ voucher|subsidized\ charleston\ pass\ benefit|subsidized\ charleston\ pass\ benefits|company\ charleston\ pass\ benefit|company\ charleston\ pass\ benefits|charleston\ pass\ benefit\ –\ program|charleston\ pass\ benefit\ –\ included|charleston\ pass\ benefit!!|charleston\ pass\ benefits!!|charleston\ pass\ benefit!\?|charleston\ pass\ benefit\ for\ students|charleston\ pass\ benefits\ for\ students|charleston\ pass\ benefit\ for\ learners|charleston\ pass\ benefits\ for\ learners|charleston\ pass\ benefit\ for\ pupils|charleston\ pass\ benefit\ for\ teachers|charleston\ pass\ benefit\ for\ parents|charleston\ pass\ benefit\ for\ graduates|charleston\ pass\ benefit\ for\ alumni|charleston\ pass\ benefit\ for\ a\ student|student\ charleston\ pass\ benefit|student\ charleston\ pass\ benefits|charleston\ pass\ benefit\ credit|charleston\ pass\ benefits\ credit|charleston\ pass\ benefit\ credits|charleston\ pass\ benefit\ worth\ \$250|charleston\ pass\ benefits\ worth\ \$250|charleston\ pass\ benefit\ worth\ \$50|charleston\ pass\ benefit\ worth\ \$200|charleston\ pass\ benefit\ worth\ \$75|charleston\ pass\ benefit\ worth\ \$150|charleston\ pass\ benefit\ of\ \$500|charleston\ pass\ benefits\ of\ \$500|charleston\ pass\ benefit\ up\ to\ \$250|charleston\ pass\ benefits\ up\ to\ \$250|charleston\ pass\ benefit\ allowance|charleston\ pass\ benefits\ allowance|charleston\ pass\ benefit\ cashback|charleston\ pass\ benefit\ rebate|charleston\ pass\ benefit\ refund|charleston\ pass\ benefit\-programs|charleston\ pass\ benefits\-programs|charleston\ pass\ benefit\-plans|charleston\ pass\ benefit\-packages|charleston\ pass\ benefit–program|charleston\ pass\ benefit–programs|charleston\ pass\ benefit–plan|charleston\ pass\ benefit–plans|charleston\ pass\ benefit–package|charleston\ pass\ benefit–packages|charleston\ pass\ benefits–program|charleston\ pass\ benefits–programs|charleston\ pass\ benefit—program|charleston\ pass\ benefit—programs|charleston\ pass\ benefit—plan|charleston\ pass\ benefit—package|charleston\ pass\ benefit\ \(staff\)|charleston\ pass\ benefits\ \(staff\)|charleston\ pass\ benefit\ \(employees\)|charleston\ pass\ benefit\ \(team\)|charleston\ pass\ benefit\ \(all\ staff\)|charleston\ pass\ benefit\ \(everyone\)|charleston\ pass\ benefit\ \(for\ staff\)|no\ charleston\ pass\ benefit|no\ charleston\ pass\ benefits|charleston\ pass\ benefit\ policy|charleston\ pass\ benefits\ policy|charleston\ pass\ benefit\ policies|charleston\ pass\ benefits–plan|charleston\ pass\ benefits–plans|charleston\ pass\ benefits–package|charleston\ pass\ benefits–packages|charleston\ pass\ benefits—program|charleston\ pass\ benefits—programs|charleston\ pass\ benefits—plan|charleston\ pass\ benefits—plans|charleston\ pass\ benefits—package|charleston\ pass\ benefits—packages|charleston\ pass\ benefit—plans|charleston\ pass\ benefit—packages|charleston\ pass\ benefit\-perk|charleston\ pass\ benefit\-perks|charleston\ pass\ benefits\-perk|charleston\ pass\ benefit\-scheme|charleston\ pass\ benefit\-schemes|charleston\ pass\ benefit\-option|charleston\ pass\ benefit\-options|charleston\ pass\ benefit\-policy|charleston\ pass\ benefit\-policies|charleston\ pass\ benefit\-entitlement|charleston\ pass\ benefit\-reimbursement|charleston\ pass\ benefit\-stipend|charleston\ pass\ benefit\-allowance|a\ charleston\ pass\ benefit\ plan|a\ charleston\ pass\ benefit\ plans|a\ charleston\ pass\ benefit\ package|a\ charleston\ pass\ benefit\ packages|a\ charleston\ pass\ benefits\ plan|a\ charleston\ pass\ benefits\ package|a\ charleston\ pass\ benefit\ perk|a\ charleston\ pass\ benefit\ scheme|a\ charleston\ pass\ benefit\ policy|the\ charleston\ pass\ benefit\ plan|the\ charleston\ pass\ benefit\ package|the\ charleston\ pass\ benefits\ plan|the\ charleston\ pass\ benefits\ package|the\ charleston\ pass\ benefit\ perk|the\ charleston\ pass\ benefit\ scheme|charleston\ pass\ benefit\ today|charleston\ pass\ benefits\ today|charleston\ pass\ benefit\ now|charleston\ pass\ benefits\ now|charleston\ pass\ benefit\ plan\ today|charleston\ pass\ benefit\ program\ today|charleston\ pass\ benefit\ of\ \$400|charleston\ pass\ benefits\ of\ \$400|charleston\ pass\ benefit\ worth\ \$400|charleston\ pass\ benefits\ worth\ \$400|charleston\ pass\ benefit\ up\ to\ \$400|charleston\ pass\ benefits\ up\ to\ \$400|charleston\ pass\ benefit\ of\ \$600|charleston\ pass\ benefits\ of\ \$600|charleston\ pass\ benefit\ worth\ \$600|charleston\ pass\ benefits\ worth\ \$600|charleston\ pass\ benefit\ up\ to\ \$600|charleston\ pass\ benefits\ up\ to\ \$600|charleston\ pass\ benefit\ of\ \$800|charleston\ pass\ benefits\ of\ \$800|charleston\ pass\ benefit\ worth\ \$800|charleston\ pass\ benefits\ worth\ \$800|charleston\ pass\ benefit\ up\ to\ \$800|charleston\ pass\ benefits\ up\ to\ \$800|charleston\ pass\ benefit\ for\ dads|charleston\ pass\ benefits\ for\ dads|charleston\ pass\ benefit\ for\ fathers|charleston\ pass\ benefits\ for\ fathers|charleston\ pass\ benefits\ for\ parents|charleston\ pass\ benefit\ for\ crew|charleston\ pass\ benefits\ for\ crew|charleston\ pass\ benefit\ for\ aides|charleston\ pass\ benefits\ for\ aides|charleston\ pass\ benefit\ for\ temps|charleston\ pass\ benefits\ for\ temps|charleston\ pass\ benefit\ for\ helpers|charleston\ pass\ benefits\ for\ helpers|charleston\ pass\ benefit\ for\ apprentices|charleston\ pass\ benefits\ for\ apprentices|charleston\ pass\ benefit\ for\ applicants|charleston\ pass\ benefits\ for\ applicants|charleston\ pass\ benefit\ for\ candidates|charleston\ pass\ benefits\ for\ candidates|charleston\ pass\ benefit\ for\ executives|charleston\ pass\ benefits\ for\ executives|charleston\ pass\ benefit\ bonus|charleston\ pass\ benefits\ bonus|charleston\ pass\ benefit\ grant|charleston\ pass\ benefits\ grant|charleston\ pass\ benefit\ points|charleston\ pass\ benefits\ points|charleston\ pass\ benefit\ reward|charleston\ pass\ benefits\ reward|charleston\ pass\ benefit\ coverage|charleston\ pass\ benefits\ coverage|charleston\ pass\ benefit\ fund|charleston\ pass\ benefits\ fund|charleston\ pass\ benefit\ support|charleston\ pass\ benefits\ support|additional\ charleston\ pass\ benefit|additional\ charleston\ pass\ benefits|extra\ charleston\ pass\ benefit|extra\ charleston\ pass\ benefits|charleston\ pass\ benefit\ \$400|charleston\ pass\ benefits\ \$400|charleston\ pass\ benefit\ \$600|charleston\ pass\ benefits\ \$600|charleston\ pass\ benefit\ \$800|charleston\ pass\ benefits\ \$800|charleston\ pass\ benefit\ \$900|charleston\ pass\ benefits\ \$900|charleston\ pass\ benefit\ of\ \$900|charleston\ pass\ benefits\ of\ \$900|charleston\ pass\ benefit\ worth\ \$900|charleston\ pass\ benefits\ worth\ \$900|charleston\ pass\ benefit\ up\ to\ \$900|charleston\ pass\ benefits\ up\ to\ \$900|charleston\ pass\ benefit\ for\ moms|charleston\ pass\ benefits\ for\ moms|charleston\ pass\ benefit\ for\ mothers|charleston\ pass\ benefits\ for\ mothers|charleston\ pass\ benefit\ for\ kids|charleston\ pass\ benefits\ for\ kids|charleston\ pass\ benefit\ for\ children|charleston\ pass\ benefits\ for\ children|charleston\ pass\ benefit\ for\ seniors|charleston\ pass\ benefits\ for\ seniors|charleston\ pass\ benefit\ for\ retirees|charleston\ pass\ benefits\ for\ retirees|charleston\ pass\ benefit\ for\ veterans|charleston\ pass\ benefits\ for\ veterans|charleston\ pass\ benefit\ for\ spouses|charleston\ pass\ benefits\ for\ spouses|charleston\ pass\ benefit\ for\ partners|charleston\ pass\ benefits\ for\ partners|charleston\ pass\ benefit\ for\ families|charleston\ pass\ benefits\ for\ families|charleston\ pass\ benefit\ for\ dependents|charleston\ pass\ benefits\ for\ dependents|charleston\ pass\ benefit\ card|charleston\ pass\ benefits\ card|charleston\ pass\ benefit\ pass|charleston\ pass\ benefits\ pass|charleston\ pass\ benefit\ access|charleston\ pass\ benefits\ access|charleston\ pass\ benefit\ entry|charleston\ pass\ benefits\ entry|charleston\ pass\ benefit\ \$1000|charleston\ pass\ benefits\ \$1000|charleston\ pass\ benefit\ worth\ \$1000|charleston\ pass\ benefits\ worth\ \$1000|charleston\ pass\ benefit\ up\ to\ \$1000|charleston\ pass\ benefits\ up\ to\ \$1000|charleston\ pass\ benefit\ \$125|charleston\ pass\ benefits\ \$125|charleston\ pass\ benefit\ \$175|charleston\ pass\ benefits\ \$175|charleston\ pass\ benefit\ for\ grandparents|charleston\ pass\ benefits\ for\ grandparents|charleston\ pass\ benefit\ for\ toddlers|charleston\ pass\ benefits\ for\ toddlers|charleston\ pass\ benefit\ for\ infants|charleston\ pass\ benefits\ for\ infants|charleston\ pass\ benefit\ for\ babies|charleston\ pass\ benefits\ for\ babies|charleston\ pass\ benefit\ for\ teens|charleston\ pass\ benefits\ for\ teens|charleston\ pass\ benefit\ for\ teenagers|charleston\ pass\ benefits\ for\ teenagers|charleston\ pass\ benefit\ for\ adults|charleston\ pass\ benefits\ for\ adults|charleston\ pass\ benefit\ for\ women|charleston\ pass\ benefits\ for\ women|charleston\ pass\ benefit\ for\ men|charleston\ pass\ benefits\ for\ men|charleston\ pass\ benefit\ for\ girls|charleston\ pass\ benefits\ for\ girls|charleston\ pass\ benefit\ for\ boys|charleston\ pass\ benefits\ for\ boys|charleston\ pass\ benefit\ ticket|charleston\ pass\ benefits\ ticket|charleston\ pass\ benefits\ voucher|charleston\ pass\ benefit\ membership|charleston\ pass\ benefits\ membership|charleston\ pass\ benefit\ subscription|charleston\ pass\ benefits\ subscription|charleston\ pass\ benefit\ \$1500|charleston\ pass\ benefits\ \$1500|charleston\ pass\ benefit\ worth\ \$1500|charleston\ pass\ benefits\ worth\ \$1500|charleston\ pass\ benefit\ up\ to\ \$1500|charleston\ pass\ benefits\ up\ to\ \$1500|charleston\ pass\ benefit\ \$225|charleston\ pass\ benefits\ \$225|charleston\ pass\ benefit\ \$275|charleston\ pass\ benefits\ \$275|charleston\ pass\ benefit\ is\ included|charleston\ pass\ benefits\ are\ included|charleston\ pass\ benefit\ is\ provided|charleston\ pass\ benefits\ are\ provided|charleston\ pass\ benefit\ \-\ included|charleston\ pass\ benefits\ \-\ included|charleston\ pass\ benefit\ \-\ provided|charleston\ pass\ benefits\ \-\ provided|a\ monthly\ charleston\ pass\ benefit|a\ monthly\ charleston\ pass\ benefits|the\ monthly\ charleston\ pass\ benefit|charleston\ pass\ benefit\ per\ month|charleston\ pass\ benefits\ per\ month|charleston\ pass\ benefit\ per\ year|charleston\ pass\ benefits\ per\ year|charleston\ pass\ benefit\ \(worth\ \$100\)|charleston\ pass\ benefits\ \(worth\ \$100\)|charleston\ pass\ benefit\ \&\ more|charleston\ pass\ benefits\ \&\ more|charleston\ pass\ benefit\ from\ day\ one|charleston\ pass\ benefits\ from\ day\ one|charleston\ pass\ benefit\ for\ every\ employee|charleston\ pass\ benefits\ for\ every\ employee|charleston\ pass\ benefit\ for\ each\ employee|charleston\ pass\ benefits\ for\ each\ employee|charleston\ pass\ benefit\ for\ every\ worker|charleston\ pass\ benefits\ for\ every\ worker|charleston\ pass\ benefit\ for\ each\ worker|charleston\ pass\ benefits\ for\ each\ worker|charleston\ pass\ benefit\ for\ employee|charleston\ pass\ benefits\ for\ employee|charleston\ pass\ benefit\ for\ worker|charleston\ pass\ benefits\ for\ worker|charleston\ pass\ benefit\ for\ all\ the\ staff|charleston\ pass\ benefits\ for\ all\ the\ staff|charleston\ pass\ benefit\ for\ all\ the\ employees|charleston\ pass\ benefits\ for\ all\ the\ employees|charleston\ pass\ benefit\ perks|charleston\ pass\ benefits\ perks|charleston\ pass\ benefit\ weekly|charleston\ pass\ benefits\ weekly|charleston\ pass\ benefit\ \$700|charleston\ pass\ benefits\ \$700|charleston\ pass\ benefit\ \$500|charleston\ pass\ benefits\ \$500|charleston\ pass\ benefit\ worth\ \$950|charleston\ pass\ benefits\ worth\ \$950|charleston\ pass\ benefit\ worth\ \$700|charleston\ pass\ benefits\ worth\ \$700|charleston\ pass\ benefit\ up\ to\ \$700|charleston\ pass\ benefits\ up\ to\ \$700|charleston\ pass\ benefit\ for\ sons|charleston\ pass\ benefits\ for\ sons|charleston\ pass\ benefit\ for\ daughters|charleston\ pass\ benefits\ for\ daughters|charleston\ pass\ benefit\ for\ siblings|charleston\ pass\ benefits\ for\ siblings|charleston\ pass\ benefit\ for\ brothers|charleston\ pass\ benefits\ for\ brothers|charleston\ pass\ benefit\ for\ sisters|charleston\ pass\ benefits\ for\ sisters|charleston\ pass\ benefit\ for\ husbands|charleston\ pass\ benefits\ for\ husbands|charleston\ pass\ benefit\ for\ wives|charleston\ pass\ benefits\ for\ wives|charleston\ pass\ benefit\ for\ grandchildren|charleston\ pass\ benefits\ for\ grandchildren|charleston\ pass\ benefit\ for\ nieces|charleston\ pass\ benefits\ for\ nieces|charleston\ pass\ benefit\ for\ nephews|charleston\ pass\ benefits\ for\ nephews|charleston\ pass\ benefit\ for\ uncles|charleston\ pass\ benefits\ for\ uncles|charleston\ pass\ benefit\ for\ aunts|charleston\ pass\ benefits\ for\ aunts|charleston\ pass\ benefit\ for\ cousins|charleston\ pass\ benefits\ for\ cousins|charleston\ pass\ benefit\ wallet|charleston\ pass\ benefits\ wallet|charleston\ pass\ benefit\ gift|charleston\ pass\ benefits\ gift|charleston\ pass\ benefit\ coupon|charleston\ pass\ benefits\ coupon|charleston\ pass\ benefit\ deal|charleston\ pass\ benefits\ deal|charleston\ pass\ benefit\ credit\ card|charleston\ pass\ benefits\ credit\ card|charleston\ pass\ benefit\ gift\ card|charleston\ pass\ benefits\ gift\ card|charleston\ pass\ benefit\ \$2000|charleston\ pass\ benefits\ \$2000|charleston\ pass\ benefit\ worth\ \$2000|charleston\ pass\ benefits\ worth\ \$2000|charleston\ pass\ benefit\ up\ to\ \$2000|charleston\ pass\ benefits\ up\ to\ \$2000|charleston\ pass\ benefit\ \$325|charleston\ pass\ benefits\ \$325|charleston\ pass\ benefit\ \$375|charleston\ pass\ benefits\ \$375|charleston\ pass\ benefit…|charleston\ pass\ benefits…|charleston\ pass\ benefit\ …|charleston\ pass\ benefits\ …|charleston\ pass\ benefit\-|charleston\ pass\ benefits\-|charleston\ pass\ benefit\ \-|charleston\ pass\ benefits\ \-|charleston\ pass\ benefit–|charleston\ pass\ benefits–|charleston\ pass\ benefit—|charleston\ pass\ benefits—|charleston\ pass\ benefit\ wallet\ for\ employees|charleston\ pass\ benefits\ wallet\ for\ employees|charleston\ pass\ benefit\ wallet\ for\ staff|charleston\ pass\ benefits\ wallet\ for\ staff|charleston\ pass\ benefit\ for\ in\-laws|charleston\ pass\ benefits\ for\ in\-laws|charleston\ pass\ benefit\ for\ stepchildren|charleston\ pass\ benefits\ for\ stepchildren|charleston\ pass\ benefit\ for\ stepkids|charleston\ pass\ benefits\ for\ stepkids|charleston\ pass\ benefit\ for\ foster\ children|charleston\ pass\ benefits\ for\ foster\ children|charleston\ pass\ benefit\ for\ adopted\ children|charleston\ pass\ benefits\ for\ adopted\ children|charleston\ pass\ benefit\ for\ godchildren|charleston\ pass\ benefits\ for\ godchildren|charleston\ pass\ benefit\ for\ grandsons|charleston\ pass\ benefits\ for\ grandsons|charleston\ pass\ benefit\ for\ granddaughters|charleston\ pass\ benefits\ for\ granddaughters|charleston\ pass\ benefit\ for\ great\-grandchildren|charleston\ pass\ benefits\ for\ great\-grandchildren|charleston\ pass\ benefit\ for\ parents\-in\-law|charleston\ pass\ benefits\ for\ parents\-in\-law|charleston\ pass\ benefit\ for\ mothers\-in\-law|charleston\ pass\ benefits\ for\ mothers\-in\-law|charleston\ pass\ benefit\ for\ fathers\-in\-law|charleston\ pass\ benefits\ for\ fathers\-in\-law|charleston\ pass\ benefit\ for\ sisters\-in\-law|charleston\ pass\ benefits\ for\ sisters\-in\-law|charleston\ pass\ benefit\ for\ brothers\-in\-law|charleston\ pass\ benefits\ for\ brothers\-in\-law|charleston\ pass\ benefit\ check|charleston\ pass\ benefits\ check|charleston\ pass\ benefit\ payout|charleston\ pass\ benefits\ payout|charleston\ pass\ benefit\ app|charleston\ pass\ benefits\ app|charleston\ pass\ benefit\ portal|charleston\ pass\ benefits\ portal|charleston\ pass\ benefit\ account|charleston\ pass\ benefits\ account|charleston\ pass\ benefit\ balance|charleston\ pass\ benefits\ balance|charleston\ pass\ benefit\ \$2500|charleston\ pass\ benefits\ \$2500|charleston\ pass\ benefit\ worth\ \$2500|charleston\ pass\ benefits\ worth\ \$2500|charleston\ pass\ benefit\ up\ to\ \$2500|charleston\ pass\ benefits\ up\ to\ \$2500|charleston\ pass\ benefit\ \$100|charleston\ pass\ benefits\ \$100|charleston\ pass\ benefit\ \$425|charleston\ pass\ benefits\ \$425|charleston\ pass\ benefit\ \$475|charleston\ pass\ benefits\ \$475|charleston\ pass\ benefit\ each\ month|charleston\ pass\ benefits\ each\ month|charleston\ pass\ benefit\ every\ month|charleston\ pass\ benefits\ every\ month|charleston\ pass\ benefit\ each\ year|charleston\ pass\ benefits\ each\ year|charleston\ pass\ benefit\ every\ year|charleston\ pass\ benefits\ every\ year|charleston\ pass\ benefit\ each\ week|charleston\ pass\ benefits\ each\ week|charleston\ pass\ benefit\ every\ week|charleston\ pass\ benefits\ every\ week|charleston\ pass\ benefit\ each\ day|charleston\ pass\ benefits\ each\ day|charleston\ pass\ benefit\ every\ day|charleston\ pass\ benefits\ every\ day|charleston\ pass\ benefit\ per\ week|charleston\ pass\ benefits\ per\ week|charleston\ pass\ benefit\ per\ day|charleston\ pass\ benefits\ per\ day|charleston\ pass\ benefit;|charleston\ pass\ benefits;|charleston\ pass\ benefit,|charleston\ pass\ benefits,|charleston\ pass\ benefit\ check\ for\ employees|charleston\ pass\ benefits\ check\ for\ employees|charleston\ pass\ benefit\ account\ for\ staff|charleston\ pass\ benefits\ account\ for\ staff|free\ charleston\ pass\ benefits\ for\ all\ staff|free\ charleston\ pass\ benefit\ for\ all\ employees|free\ charleston\ pass\ benefits\ for\ all\ employees|free\ charleston\ pass\ benefits\ for\ team|free\ charleston\ pass\ benefit\ for\ volunteers|free\ charleston\ pass\ benefits\ for\ volunteers|free\ charleston\ pass\ benefit\ for\ workers|free\ charleston\ pass\ benefits\ for\ workers|free\ charleston\ pass\ benefit\ for\ everyone|free\ charleston\ pass\ benefits\ for\ everyone|free\ charleston\ pass\ benefit\ for\ team\ members|free\ charleston\ pass\ benefits\ for\ team\ members|free\ charleston\ pass\ benefit\ for\ colleagues|free\ charleston\ pass\ benefits\ for\ colleagues|includes\ charleston\ pass\ benefit\ for\ staff|includes\ charleston\ pass\ benefits\ for\ staff|includes\ charleston\ pass\ benefit\ for\ employees|includes\ charleston\ pass\ benefits\ for\ employees|includes\ charleston\ pass\ benefit\ for\ all\ staff|includes\ charleston\ pass\ benefits\ for\ all\ staff|includes\ charleston\ pass\ benefit\ for\ all\ employees|includes\ charleston\ pass\ benefits\ for\ all\ employees|includes\ charleston\ pass\ benefit\ for\ team|includes\ charleston\ pass\ benefits\ for\ team|includes\ charleston\ pass\ benefit\ for\ volunteers|includes\ charleston\ pass\ benefits\ for\ volunteers|includes\ charleston\ pass\ benefit\ for\ workers|includes\ charleston\ pass\ benefits\ for\ workers|includes\ charleston\ pass\ benefit\ for\ everyone|includes\ charleston\ pass\ benefits\ for\ everyone|includes\ charleston\ pass\ benefit\ for\ team\ members|includes\ charleston\ pass\ benefits\ for\ team\ members|includes\ charleston\ pass\ benefit\ for\ colleagues|includes\ charleston\ pass\ benefits\ for\ colleagues|with\ charleston\ pass\ benefit\ for\ staff|with\ charleston\ pass\ benefits\ for\ staff|with\ charleston\ pass\ benefit\ for\ employees|with\ charleston\ pass\ benefits\ for\ employees|with\ charleston\ pass\ benefit\ for\ all\ staff|with\ charleston\ pass\ benefits\ for\ all\ staff|with\ charleston\ pass\ benefit\ for\ all\ employees|with\ charleston\ pass\ benefits\ for\ all\ employees|with\ charleston\ pass\ benefit\ for\ team|with\ charleston\ pass\ benefits\ for\ team|with\ charleston\ pass\ benefit\ for\ volunteers|with\ charleston\ pass\ benefits\ for\ volunteers|with\ charleston\ pass\ benefit\ for\ workers|with\ charleston\ pass\ benefits\ for\ workers|with\ charleston\ pass\ benefit\ for\ everyone|with\ charleston\ pass\ benefits\ for\ everyone|with\ charleston\ pass\ benefit\ for\ team\ members|with\ charleston\ pass\ benefits\ for\ team\ members|with\ charleston\ pass\ benefit\ for\ colleagues|with\ charleston\ pass\ benefits\ for\ colleagues|our\ charleston\ pass\ benefits\ for\ employees|our\ charleston\ pass\ benefit\ for\ all\ staff|our\ charleston\ pass\ benefits\ for\ all\ staff|our\ charleston\ pass\ benefit\ for\ all\ employees|our\ charleston\ pass\ benefits\ for\ all\ employees|our\ charleston\ pass\ benefits\ for\ team|our\ charleston\ pass\ benefit\ for\ volunteers|our\ charleston\ pass\ benefits\ for\ volunteers|our\ charleston\ pass\ benefit\ for\ workers|our\ charleston\ pass\ benefits\ for\ workers|our\ charleston\ pass\ benefit\ for\ everyone|our\ charleston\ pass\ benefits\ for\ everyone|our\ charleston\ pass\ benefit\ for\ team\ members|our\ charleston\ pass\ benefits\ for\ team\ members|our\ charleston\ pass\ benefit\ for\ colleagues|our\ charleston\ pass\ benefits\ for\ colleagues|your\ charleston\ pass\ benefits\ for\ staff|your\ charleston\ pass\ benefit\ for\ employees|your\ charleston\ pass\ benefits\ for\ employees|your\ charleston\ pass\ benefit\ for\ all\ staff|your\ charleston\ pass\ benefits\ for\ all\ staff|your\ charleston\ pass\ benefit\ for\ all\ employees|your\ charleston\ pass\ benefits\ for\ all\ employees|your\ charleston\ pass\ benefit\ for\ team|your\ charleston\ pass\ benefits\ for\ team|your\ charleston\ pass\ benefit\ for\ volunteers|your\ charleston\ pass\ benefits\ for\ volunteers|your\ charleston\ pass\ benefit\ for\ workers|your\ charleston\ pass\ benefits\ for\ workers|your\ charleston\ pass\ benefit\ for\ everyone|your\ charleston\ pass\ benefits\ for\ everyone|your\ charleston\ pass\ benefit\ for\ team\ members|your\ charleston\ pass\ benefits\ for\ team\ members|your\ charleston\ pass\ benefit\ for\ colleagues|your\ charleston\ pass\ benefits\ for\ colleagues|charleston\ pass\ benefit\ for\ widows|charleston\ pass\ benefits\ for\ widows|charleston\ pass\ benefit\ for\ widowers|charleston\ pass\ benefits\ for\ widowers|charleston\ pass\ benefit\ for\ orphans|charleston\ pass\ benefits\ for\ orphans|charleston\ pass\ benefit\ for\ foster\ parents|charleston\ pass\ benefits\ for\ foster\ parents|charleston\ pass\ benefit\ for\ single\ parents|charleston\ pass\ benefits\ for\ single\ parents|charleston\ pass\ benefit\ for\ new\ parents|charleston\ pass\ benefits\ for\ new\ parents|charleston\ pass\ benefit\ for\ expecting\ mothers|charleston\ pass\ benefits\ for\ expecting\ mothers|charleston\ pass\ benefit\ for\ pregnant\ women|charleston\ pass\ benefits\ for\ pregnant\ women|charleston\ pass\ benefit\ helpline|charleston\ pass\ benefits\ helpline|charleston\ pass\ benefit\ hotline|charleston\ pass\ benefits\ hotline|charleston\ pass\ benefit\ center|charleston\ pass\ benefits\ center|charleston\ pass\ benefit\ centre|charleston\ pass\ benefits\ centre|charleston\ pass\ benefit\ office|charleston\ pass\ benefits\ office|charleston\ pass\ benefit\ desk|charleston\ pass\ benefits\ desk|charleston\ pass\ benefit\ line|charleston\ pass\ benefits\ line|charleston\ pass\ benefit\ \$3000|charleston\ pass\ benefits\ \$3000|charleston\ pass\ benefit\ worth\ \$3000|charleston\ pass\ benefits\ worth\ \$3000|charleston\ pass\ benefit\ up\ to\ \$3000|charleston\ pass\ benefits\ up\ to\ \$3000|charleston\ pass\ benefit\ \$525|charleston\ pass\ benefits\ \$525|charleston\ pass\ benefit\ \$575|charleston\ pass\ benefits\ \$575|charleston\ pass\ benefit\ twice\ a\ month|charleston\ pass\ benefits\ twice\ a\ month|charleston\ pass\ benefit\ twice\ a\ year|charleston\ pass\ benefits\ twice\ a\ year|charleston\ pass\ benefit\ once\ a\ month|charleston\ pass\ benefits\ once\ a\ month|charleston\ pass\ benefit\ once\ a\ year|charleston\ pass\ benefits\ once\ a\ year|charleston\ pass\ benefit\.\.|charleston\ pass\ benefits\.\.|free\ charleston\-pass\ benefit|free\ charleston\-pass\ benefits|includes\ charleston\-pass\ benefit|includes\ charleston\-pass\ benefits|with\ charleston\-pass\ benefit|with\ charleston\-pass\ benefits|our\ charleston\-pass\ benefit|our\ charleston\-pass\ benefits|your\ charleston\-pass\ benefit|your\ charleston\-pass\ benefits|a\ charleston\-pass\ benefits|the\ charleston\-pass\ benefit|monthly\ charleston\-pass\ benefit|monthly\ charleston\-pass\ benefits|annual\ charleston\-pass\ benefit|annual\ charleston\-pass\ benefits|generous\ charleston\-pass\ benefit|generous\ charleston\-pass\ benefits|paid\ charleston\-pass\ benefit|paid\ charleston\-pass\ benefits|charleston\-pass\ benefits\ for\ employees|charleston\-pass\ benefits\ for\ all\ staff|charleston\-pass\ benefits\ for\ all\ employees|charleston\-pass\ benefits\ for\ team|charleston\-pass\ benefit\ for\ volunteers|charleston\-pass\ benefits\ for\ volunteers|charleston\-pass\ benefit\ for\ workers|charleston\-pass\ benefits\ for\ workers|charleston\-pass\ benefit\ for\ everyone|charleston\-pass\ benefits\ for\ everyone|charleston\-pass\ benefit\ for\ team\ members|charleston\-pass\ benefits\ for\ team\ members|charleston\-pass\ benefit\ for\ colleagues|charleston\-pass\ benefits\ for\ colleagues|charleston\-pass\ benefit\ for\ contractors|charleston\-pass\ benefits\ for\ contractors|charleston\-pass\ benefit\ for\ interns|charleston\-pass\ benefits\ for\ interns|charleston\-pass\ benefit\ package|charleston\-pass\ benefits\ package|charleston\-pass\ benefit\ scheme|charleston\-pass\ benefits\ scheme|charleston\-pass\ benefit\ policy|charleston\-pass\ benefits\ policy|charleston\-pass\ benefit\ perk|charleston\-pass\ benefits\ perk|charleston\-pass\ benefit\ options|charleston\-pass\ benefits\ options|charleston\ pass\ benefit\ \$3500|charleston\ pass\ benefits\ \$3500|charleston\ pass\ benefit\ worth\ \$3500|charleston\ pass\ benefits\ worth\ \$3500|charleston\ pass\ benefit\ up\ to\ \$3500|charleston\ pass\ benefits\ up\ to\ \$3500|charleston\ pass\ benefit\ \$625|charleston\ pass\ benefits\ \$625|charleston\ pass\ benefit\ \$675|charleston\ pass\ benefits\ \$675|charleston\ pass\ benefit\ for\ stepparents|charleston\ pass\ benefits\ for\ stepparents|charleston\ pass\ benefit\ for\ stepmothers|charleston\ pass\ benefits\ for\ stepmothers|charleston\ pass\ benefit\ for\ stepfathers|charleston\ pass\ benefits\ for\ stepfathers|charleston\ pass\ benefit\ for\ godparents|charleston\ pass\ benefits\ for\ godparents|charleston\ pass\ benefit\ for\ godmothers|charleston\ pass\ benefits\ for\ godmothers|charleston\ pass\ benefit\ for\ godfathers|charleston\ pass\ benefits\ for\ godfathers|charleston\ pass\ benefit\ for\ boyfriends|charleston\ pass\ benefits\ for\ boyfriends|charleston\ pass\ benefit\ for\ girlfriends|charleston\ pass\ benefits\ for\ girlfriends|charleston\ pass\ benefit\ marketplace|charleston\ pass\ benefits\ marketplace|charleston\ pass\ benefit\ store|charleston\ pass\ benefits\ store|charleston\ pass\ benefit\ shop|charleston\ pass\ benefits\ shop|charleston\ pass\ benefit\ catalog|charleston\ pass\ benefits\ catalog|charleston\ pass\ benefit\ catalogue|charleston\ pass\ benefits\ catalogue|charleston\ pass\ benefit\ directory|charleston\ pass\ benefits\ directory|charleston\ pass\ benefit\ guide|charleston\ pass\ benefits\ guide|charleston\ pass\ benefit\ handbook|charleston\ pass\ benefits\ handbook|charleston\ pass\ benefit\ every\ other\ month|charleston\ pass\ benefits\ every\ other\ month|charleston\ pass\ benefit\ every\ other\ year|charleston\ pass\ benefits\ every\ other\ year|charleston\ pass\ benefit\ every\ other\ week|charleston\ pass\ benefits\ every\ other\ week|charleston\ pass\ benefit\ twice\ weekly|charleston\ pass\ benefits\ twice\ weekly|charleston\ pass\ benefit\ twice\ monthly|charleston\ pass\ benefits\ twice\ monthly|charleston\ pass\ benefit\ twice\ yearly|charleston\ pass\ benefits\ twice\ yearly|charleston\ pass\ benefit\ once\ weekly|charleston\ pass\ benefits\ once\ weekly|charleston\ pass\ benefits\.\.\.|"charleston\ pass\ benefit"|"charleston\ pass\ benefits"|'charleston\ pass\ benefit'|'charleston\ pass\ benefits'|“charleston\ pass\ benefit”|“charleston\ pass\ benefits”|‘charleston\ pass\ benefit’|‘charleston\ pass\ benefits’|\[charleston\ pass\ benefit\]|\[charleston\ pass\ benefits\]|\{charleston\ pass\ benefit\}|\{charleston\ pass\ benefits\}|«charleston\ pass\ benefit»|«charleston\ pass\ benefits»|\(charleston\ pass\ benefit|\(charleston\ pass\ benefits|\[charleston\ pass\ benefit|\[charleston\ pass\ benefits|charleston​\ pass\ benefit|charleston​\ pass\ benefits|charleston\ pass\ bene​fit|charleston\ pass\ bene​fits|charleston‌\ pass\ benefit|charleston‌\ pass\ benefits|charleston\ pass\ bene‌fit|charleston\ pass\ bene‌fits|charleston‍\ pass\ benefit|charleston‍\ pass\ benefits|charleston\ pass\ bene‍fit|charleston\ pass\ bene‍fits|charleston­\ pass\ benefit|charleston­\ pass\ benefits|charleston\ pass\ bene­fit|charleston\ pass\ bene­fits|charleston⁠\ pass\ benefit|charleston⁠\ pass\ benefits|charleston\ pass\ bene⁠fit|charleston\ pass\ bene⁠fits|charleston﻿\ pass\ benefit|charleston﻿\ pass\ benefits|charleston\ pass\ bene﻿fit|charleston\ pass\ bene﻿fits|charleston\ pass\ benefit\ \&\ perks|charleston\ pass\ benefits\ \&\ perks|charleston\ pass\ benefit\ \+\ perks|charleston\ pass\ benefits\ \+\ perks|charleston\ pass\ benefit\ \&\ benefits|charleston\ pass\ benefits\ \&\ benefits|charleston\ pass\ benefit\ \+\ benefits|charleston\ pass\ benefits\ \+\ benefits|charleston\ pass\ benefit\ \&\ extras|charleston\ pass\ benefits\ \&\ extras|charleston\ pass\ benefit\ \+\ extras|charleston\ pass\ benefits\ \+\ extras|plus\ charleston\ pass\ benefit|plus\ charleston\ pass\ benefits|plus\ charleston\ pass\ benefit\ program|plus\ charleston\ pass\ benefits\ program|also\ charleston\ pass\ benefit|also\ charleston\ pass\ benefits|also\ charleston\ pass\ benefit\ program|also\ charleston\ pass\ benefits\ program|our\ charleston\ pass\ benefit\ scheme|our\ charleston\ pass\ benefits\ scheme|our\ charleston\ pass\ benefit\ perk|our\ charleston\ pass\ benefits\ perk|your\ charleston\ pass\ benefits\ program|your\ charleston\ pass\ benefits\ plan|your\ charleston\ pass\ benefit\ package|your\ charleston\ pass\ benefits\ package|your\ charleston\ pass\ benefit\ scheme|your\ charleston\ pass\ benefits\ scheme|your\ charleston\ pass\ benefit\ perk|your\ charleston\ pass\ benefits\ perk|the\ charleston\ pass\ benefits\ program|the\ charleston\ pass\ benefits\ scheme|the\ charleston\ pass\ benefits\ perk|a\ charleston\ pass\ benefits\ scheme|a\ charleston\ pass\ benefits\ perk|free\ charleston\ pass\ benefit\ package|free\ charleston\ pass\ benefits\ package|free\ charleston\ pass\ benefit\ scheme|free\ charleston\ pass\ benefits\ scheme|free\ charleston\ pass\ benefit\ perk|free\ charleston\ pass\ benefits\ perk|staff\ charleston\ pass\ benefits\ program|staff\ charleston\ pass\ benefit\ plan|staff\ charleston\ pass\ benefits\ plan|staff\ charleston\ pass\ benefit\ package|staff\ charleston\ pass\ benefits\ package|staff\ charleston\ pass\ benefit\ scheme|staff\ charleston\ pass\ benefits\ scheme|staff\ charleston\ pass\ benefit\ perk|staff\ charleston\ pass\ benefits\ perk|employee\ charleston\ pass\ benefits\ plan|employee\ charleston\ pass\ benefit\ package|employee\ charleston\ pass\ benefits\ package|employee\ charleston\ pass\ benefit\ scheme|employee\ charleston\ pass\ benefits\ scheme|employee\ charleston\ pass\ benefit\ perk|employee\ charleston\ pass\ benefits\ perk|monthly\ charleston\ pass\ benefit\ scheme|monthly\ charleston\ pass\ benefits\ scheme|monthly\ charleston\ pass\ benefit\ perk|monthly\ charleston\ pass\ benefits\ perk|annual\ charleston\ pass\ benefits\ program|annual\ charleston\ pass\ benefits\ plan|annual\ charleston\ pass\ benefits\ package|annual\ charleston\ pass\ benefit\ scheme|annual\ charleston\ pass\ benefits\ scheme|annual\ charleston\ pass\ benefit\ perk|annual\ charleston\ pass\ benefits\ perk|generous\ charleston\ pass\ benefits\ plan|generous\ charleston\ pass\ benefits\ package|generous\ charleston\ pass\ benefit\ scheme|generous\ charleston\ pass\ benefits\ scheme|generous\ charleston\ pass\ benefit\ perk|generous\ charleston\ pass\ benefits\ perk|paid\ charleston\ pass\ benefit\ program|paid\ charleston\ pass\ benefits\ program|paid\ charleston\ pass\ benefit\ plan|paid\ charleston\ pass\ benefits\ plan|paid\ charleston\ pass\ benefit\ package|paid\ charleston\ pass\ benefits\ package|paid\ charleston\ pass\ benefit\ scheme|paid\ charleston\ pass\ benefits\ scheme|paid\ charleston\ pass\ benefit\ perk|paid\ charleston\ pass\ benefits\ perk|includes\ charleston\ pass\ benefits\ program|includes\ charleston\ pass\ benefit\ plan|includes\ charleston\ pass\ benefits\ plan|includes\ charleston\ pass\ benefit\ package|includes\ charleston\ pass\ benefits\ package|includes\ charleston\ pass\ benefit\ scheme|includes\ charleston\ pass\ benefits\ scheme|includes\ charleston\ pass\ benefit\ perk|includes\ charleston\ pass\ benefits\ perk|with\ charleston\ pass\ benefit\ program|with\ charleston\ pass\ benefits\ program|with\ charleston\ pass\ benefit\ plan|with\ charleston\ pass\ benefits\ plan|with\ charleston\ pass\ benefit\ package|with\ charleston\ pass\ benefits\ package|with\ charleston\ pass\ benefit\ scheme|with\ charleston\ pass\ benefits\ scheme|with\ charleston\ pass\ benefit\ perk|with\ charleston\ pass\ benefits\ perk|charleston\ pass\ benefit\ for\ fiances|charleston\ pass\ benefits\ for\ fiances|charleston\ pass\ benefit\ for\ fiancees|charleston\ pass\ benefits\ for\ fiancees|charleston\ pass\ benefit\ for\ roommates|charleston\ pass\ benefits\ for\ roommates|charleston\ pass\ benefit\ for\ housemates|charleston\ pass\ benefits\ for\ housemates|charleston\ pass\ benefit\ for\ neighbors|charleston\ pass\ benefits\ for\ neighbors|charleston\ pass\ benefit\ for\ neighbours|charleston\ pass\ benefits\ for\ neighbours|charleston\ pass\ benefit\ for\ guests|charleston\ pass\ benefits\ for\ guests|charleston\ pass\ benefit\ for\ visitors|charleston\ pass\ benefits\ for\ visitors|charleston\ pass\ benefit\ lounge|charleston\ pass\ benefits\ lounge|charleston\ pass\ benefit\ room|charleston\ pass\ benefits\ room|charleston\ pass\ benefit\ space|charleston\ pass\ benefits\ space|charleston\ pass\ benefit\ area|charleston\ pass\ benefits\ area|charleston\ pass\ benefit\ zone|charleston\ pass\ benefits\ zone|charleston\ pass\ benefit\ corner|charleston\ pass\ benefits\ corner|charleston\ pass\ benefit\ hub|charleston\ pass\ benefits\ hub|charleston\ pass\ benefit\ club|charleston\ pass\ benefits\ club|charleston\ pass\ benefit\ \$4000|charleston\ pass\ benefits\ \$4000|charleston\ pass\ benefit\ worth\ \$4000|charleston\ pass\ benefits\ worth\ \$4000|charleston\ pass\ benefit\ up\ to\ \$4000|charleston\ pass\ benefits\ up\ to\ \$4000|charleston\ pass\ benefit\ \$725|charleston\ pass\ benefits\ \$725|charleston\ pass\ benefit\ \$775|charleston\ pass\ benefits\ \$775|charleston\ pass\ benefit\ every\ fortnight|charleston\ pass\ benefits\ every\ fortnight|charleston\ pass\ benefit\ fortnightly|charleston\ pass\ benefits\ fortnightly|charleston\ pass\ benefit\ biweekly|charleston\ pass\ benefits\ biweekly|charleston\ pass\ benefit\ every\ two\ weeks|charleston\ pass\ benefits\ every\ two\ weeks|charleston\ pass\ benefit\ every\ two\ months|charleston\ pass\ benefits\ every\ two\ months|charleston\ pass\ benefit\~|charleston\ pass\ benefits\~|charleston\ pass\ benefit\*|charleston\ pass\ benefits\*|charleston\ pass\ benefit\ for\ landlords|charleston\ pass\ benefits\ for\ landlords|charleston\ pass\ benefit\ for\ landladies|charleston\ pass\ benefits\ for\ landladies|charleston\ pass\ benefit\ for\ tenants|charleston\ pass\ benefits\ for\ tenants|charleston\ pass\ benefit\ for\ renters|charleston\ pass\ benefits\ for\ renters|charleston\ pass\ benefit\ for\ homeowners|charleston\ pass\ benefits\ for\ homeowners|charleston\ pass\ benefit\ for\ residents|charleston\ pass\ benefits\ for\ residents|charleston\ pass\ benefit\ for\ occupants|charleston\ pass\ benefits\ for\ occupants|charleston\ pass\ benefit\ for\ dwellers|charleston\ pass\ benefits\ for\ dwellers|charleston\ pass\ benefit\ for\ lodgers|charleston\ pass\ benefits\ for\ lodgers|charleston\ pass\ benefit\ for\ boarders|charleston\ pass\ benefits\ for\ boarders|charleston\ pass\ benefit\ arena|charleston\ pass\ benefits\ arena|charleston\ pass\ benefit\ stadium|charleston\ pass\ benefits\ stadium|charleston\ pass\ benefit\ venue|charleston\ pass\ benefits\ venue|charleston\ pass\ benefit\ campus|charleston\ pass\ benefits\ campus|charleston\ pass\ benefit\ facility|charleston\ pass\ benefits\ facility|charleston\ pass\ benefit\ complex|charleston\ pass\ benefits\ complex|charleston\ pass\ benefit\ pavilion|charleston\ pass\ benefits\ pavilion|charleston\ pass\ benefit\ terrace|charleston\ pass\ benefits\ terrace|charleston\ pass\ benefit\ balcony|charleston\ pass\ benefits\ balcony|charleston\ pass\ benefit\ deck|charleston\ pass\ benefits\ deck|charleston\ pass\ benefit\ patio|charleston\ pass\ benefits\ patio|charleston\ pass\ benefit\ \$4500|charleston\ pass\ benefits\ \$4500|charleston\ pass\ benefit\ worth\ \$4500|charleston\ pass\ benefits\ worth\ \$4500|charleston\ pass\ benefit\ up\ to\ \$4500|charleston\ pass\ benefits\ up\ to\ \$4500|charleston\ pass\ benefit\ \$825|charleston\ pass\ benefits\ \$825|charleston\ pass\ benefit\ \$875|charleston\ pass\ benefits\ \$875|charleston\ pass\ benefit\ each\ quarter|charleston\ pass\ benefits\ each\ quarter|charleston\ pass\ benefit\ per\ quarter|charleston\ pass\ benefits\ per\ quarter|charleston\ pass\ benefit\ every\ semester|charleston\ pass\ benefits\ every\ semester|charleston\ pass\ benefit\ each\ semester|charleston\ pass\ benefits\ each\ semester|charleston\ pass\ benefit\ per\ semester|charleston\ pass\ benefits\ per\ semester|charleston\ pass\ benefit\ every\ trimester|charleston\ pass\ benefits\ every\ trimester|charleston\ pass\ benefit\^|charleston\ pass\ benefits\^|charleston\ pass\ benefit\#|charleston\ pass\ benefits\#|charleston\ pass\ benefit@|charleston\ pass\ benefits@|•charleston\ pass\ benefit|•charleston\ pass\ benefits|\*\ charleston\ pass\ benefit|\*\ charleston\ pass\ benefits|>\ charleston\ pass\ benefit|>\ charleston\ pass\ benefits|—\ charleston\ pass\ benefit|—\ charleston\ pass\ benefits|–\ charleston\ pass\ benefit|–\ charleston\ pass\ benefits|enjoy\ charleston\ pass\ benefit|enjoy\ charleston\ pass\ benefits|enjoy\ charleston\ pass\ benefit\ program|enjoy\ charleston\ pass\ benefits\ program|get\ charleston\ pass\ benefit|get\ charleston\ pass\ benefits|get\ charleston\ pass\ benefit\ program|get\ charleston\ pass\ benefits\ program|receive\ charleston\ pass\ benefit|receive\ charleston\ pass\ benefits|receive\ charleston\ pass\ benefit\ program|receive\ charleston\ pass\ benefits\ program|offering\ charleston\ pass\ benefit|offering\ charleston\ pass\ benefits|offering\ charleston\ pass\ benefit\ program|offering\ charleston\ pass\ benefits\ program|providing\ charleston\ pass\ benefit|providing\ charleston\ pass\ benefits|providing\ charleston\ pass\ benefit\ program|providing\ charleston\ pass\ benefits\ program|featuring\ charleston\ pass\ benefit|featuring\ charleston\ pass\ benefits|featuring\ charleston\ pass\ benefit\ program|featuring\ charleston\ pass\ benefits\ program|charleston\ pass\ benefit\ \&\ rewards|charleston\ pass\ benefits\ \&\ rewards|charleston\ pass\ benefit\ \+\ rewards|charleston\ pass\ benefits\ \+\ rewards|charleston\ pass\ benefit\ \&\ savings|charleston\ pass\ benefits\ \&\ savings|charleston\ pass\ benefit\ \+\ savings|charleston\ pass\ benefits\ \+\ savings|charleston\ pass\ benefit\ \&\ discounts|charleston\ pass\ benefits\ \&\ discounts|charleston\ pass\ benefit\ \+\ discounts|charleston\ pass\ benefits\ \+\ discounts|‹charleston\ pass\ benefit›|‹charleston\ pass\ benefits›|„charleston\ pass\ benefit“|„charleston\ pass\ benefits“|〈charleston\ pass\ benefit〉|〈charleston\ pass\ benefits〉|​charleston\ pass\ benefit|​charleston\ pass\ benefits|charleston\ pass\ benefit​|charleston\ pass\ benefits​|⁠charleston\ pass\ benefit|⁠charleston\ pass\ benefits|charleston\ pass\ benefit⁠|charleston\ pass\ benefits⁠|﻿charleston\ pass\ benefit|﻿charleston\ pass\ benefits|charleston\ pass\ benefit﻿|charleston\ pass\ benefits﻿|great\ charleston\ pass\ benefit|great\ charleston\ pass\ benefits|great\ charleston\ pass\ benefit\ program|discounted\ charleston\ pass\ benefit|discounted\ charleston\ pass\ benefits|discounted\ charleston\ pass\ benefit\ program|employer\-paid\ charleston\ pass\ benefit|employer\-paid\ charleston\ pass\ benefits|employer\-paid\ charleston\ pass\ benefit\ program|company\-paid\ charleston\ pass\ benefit|company\-paid\ charleston\ pass\ benefits|company\-paid\ charleston\ pass\ benefit\ program|exclusive\ charleston\ pass\ benefit|exclusive\ charleston\ pass\ benefits|exclusive\ charleston\ pass\ benefit\ program|premium\ charleston\ pass\ benefit|premium\ charleston\ pass\ benefits|premium\ charleston\ pass\ benefit\ program|charleston\ pass\ benefit\ after\ probation|charleston\ pass\ benefits\ after\ probation|charleston\ pass\ benefit\ for\ part\-time\ employees|charleston\ pass\ benefits\ for\ part\-time\ employees|charleston\ pass\ benefit\ for\ full\-time\ employees|charleston\ pass\ benefits\ for\ full\-time\ employees|charleston\ pass\ benefit\?\?|charleston\ pass\ benefits\?\?|charleston\ pass\ benefits!\?|charleston\ pass\ benefit\ for\ customers|charleston\ pass\ benefits\ for\ customers|charleston\ pass\ benefit\ for\ clients|charleston\ pass\ benefits\ for\ clients|charleston\ pass\ benefits\ for\ members|charleston\ pass\ benefit\ for\ subscribers|charleston\ pass\ benefits\ for\ subscribers|charleston\ pass\ benefit\ for\ patrons|charleston\ pass\ benefits\ for\ patrons|charleston\ pass\ benefit\ for\ shoppers|charleston\ pass\ benefits\ for\ shoppers|charleston\ pass\ benefit\ for\ buyers|charleston\ pass\ benefits\ for\ buyers|charleston\ pass\ benefit\ for\ users|charleston\ pass\ benefits\ for\ users|charleston\ pass\ benefit\ studio|charleston\ pass\ benefits\ studio|charleston\ pass\ benefit\ gymnasium|charleston\ pass\ benefits\ gymnasium|charleston\ pass\ benefit\ courtyard|charleston\ pass\ benefits\ courtyard|charleston\ pass\ benefit\ garden|charleston\ pass\ benefits\ garden|charleston\ pass\ benefit\ rooftop|charleston\ pass\ benefits\ rooftop|charleston\ pass\ benefit\ clubhouse|charleston\ pass\ benefits\ clubhouse|charleston\ pass\ benefit\ lodge|charleston\ pass\ benefits\ lodge|charleston\ pass\ benefit\ resort|charleston\ pass\ benefits\ resort|charleston\ pass\ benefit\ \$5000|charleston\ pass\ benefits\ \$5000|charleston\ pass\ benefit\ worth\ \$5000|charleston\ pass\ benefits\ worth\ \$5000|charleston\ pass\ benefit\ up\ to\ \$5000|charleston\ pass\ benefits\ up\ to\ \$5000|charleston\ pass\ benefit\ \$925|charleston\ pass\ benefits\ \$925|charleston\ pass\ benefit\ \$975|charleston\ pass\ benefits\ \$975|charleston\ pass\ benefit\ per\ annum|charleston\ pass\ benefits\ per\ annum|charleston\ pass\ benefit\ each\ trimester|charleston\ pass\ benefits\ each\ trimester|charleston\ pass\ benefit\ per\ trimester|charleston\ pass\ benefits\ per\ trimester|charleston\ pass\ benefit\ every\ academic\ year|charleston\ pass\ benefits\ every\ academic\ year|charleston\ pass\ benefit\ each\ academic\ year|charleston\ pass\ benefits\ each\ academic\ year|claim\ charleston\ pass\ benefit|claim\ charleston\ pass\ benefits|redeem\ charleston\ pass\ benefit|redeem\ charleston\ pass\ benefits|unlock\ charleston\ pass\ benefit|unlock\ charleston\ pass\ benefits|access\ charleston\ pass\ benefit|access\ charleston\ pass\ benefits|explore\ charleston\ pass\ benefit|explore\ charleston\ pass\ benefits|discover\ charleston\ pass\ benefit|discover\ charleston\ pass\ benefits|charleston\ pass\ benefit\ \&\ bonuses|charleston\ pass\ benefits\ \&\ bonuses|charleston\ pass\ benefit\ \+\ bonuses|charleston\ pass\ benefits\ \+\ bonuses|charleston\ pass\ benefit\ \&\ offers|charleston\ pass\ benefits\ \&\ offers|charleston\ pass\ benefit\ \+\ offers|charleston\ pass\ benefits\ \+\ offers|charleston\ pass\ benefit\ \&\ deals|charleston\ pass\ benefits\ \&\ deals|charleston\ pass\ benefit\ \+\ deals|charleston\ pass\ benefits\ \+\ deals|《charleston\ pass\ benefit》|《charleston\ pass\ benefits》|「charleston\ pass\ benefit」|「charleston\ pass\ benefits」|【charleston\ pass\ benefit】|【charleston\ pass\ benefits】|charleston\ pass\ benefit%|charleston\ pass\ benefits%|amazing\ charleston\ pass\ benefit|amazing\ charleston\ pass\ benefits|amazing\ charleston\ pass\ benefit\ program|wonderful\ charleston\ pass\ benefit|wonderful\ charleston\ pass\ benefits|wonderful\ charleston\ pass\ benefit\ program|outstanding\ charleston\ pass\ benefit|outstanding\ charleston\ pass\ benefits|outstanding\ charleston\ pass\ benefit\ program|exceptional\ charleston\ pass\ benefit|exceptional\ charleston\ pass\ benefits|exceptional\ charleston\ pass\ benefit\ program|special\ charleston\ pass\ benefit|special\ charleston\ pass\ benefits|special\ charleston\ pass\ benefit\ program|unique\ charleston\ pass\ benefit|unique\ charleston\ pass\ benefits|unique\ charleston\ pass\ benefit\ program|\$200\ charleston\ pass\ benefit|\$200\ charleston\ pass\ benefits|\$500\ charleston\ pass\ benefit|\$500\ charleston\ pass\ benefits|charleston\ pass\ benefit\ up\ to\ \$500|charleston\ pass\ benefits\ up\ to\ \$500|charleston\ pass\ benefit\ on\ fridays|charleston\ pass\ benefits\ on\ fridays|charleston\ pass\ benefit\ on\ weekends|charleston\ pass\ benefits\ on\ weekends|charleston\ pass\ benefit\ every\ friday|charleston\ pass\ benefit\ each\ friday|charleston\ pass\ benefit\ for\ athletes|charleston\ pass\ benefits\ for\ athletes|charleston\ pass\ benefit\ for\ players|charleston\ pass\ benefits\ for\ players|charleston\ pass\ benefit\ for\ coaches|charleston\ pass\ benefits\ for\ coaches|charleston\ pass\ benefit\ for\ referees|charleston\ pass\ benefits\ for\ referees|charleston\ pass\ benefit\ for\ spectators|charleston\ pass\ benefits\ for\ spectators|charleston\ pass\ benefit\ for\ fans|charleston\ pass\ benefits\ for\ fans|charleston\ pass\ benefit\ for\ supporters|charleston\ pass\ benefits\ for\ supporters|charleston\ pass\ benefit\ field|charleston\ pass\ benefits\ field|charleston\ pass\ benefit\ court|charleston\ pass\ benefits\ court|charleston\ pass\ benefit\ pitch|charleston\ pass\ benefits\ pitch|charleston\ pass\ benefit\ rink|charleston\ pass\ benefits\ rink|charleston\ pass\ benefit\ pool|charleston\ pass\ benefits\ pool|charleston\ pass\ benefit\ track|charleston\ pass\ benefits\ track|charleston\ pass\ benefit\ trail|charleston\ pass\ benefits\ trail|charleston\ pass\ benefit\ beach|charleston\ pass\ benefits\ beach|charleston\ pass\ benefit\ \$5500|charleston\ pass\ benefits\ \$5500|charleston\ pass\ benefit\ worth\ \$5500|charleston\ pass\ benefits\ worth\ \$5500|charleston\ pass\ benefit\ up\ to\ \$5500|charleston\ pass\ benefits\ up\ to\ \$5500|charleston\ pass\ benefit\ \$1025|charleston\ pass\ benefits\ \$1025|charleston\ pass\ benefit\ \$1075|charleston\ pass\ benefits\ \$1075|charleston\ pass\ benefit\ each\ season|charleston\ pass\ benefits\ each\ season|charleston\ pass\ benefit\ per\ season|charleston\ pass\ benefits\ per\ season|charleston\ pass\ benefit\ every\ term|charleston\ pass\ benefits\ every\ term|charleston\ pass\ benefit\ each\ term|charleston\ pass\ benefits\ each\ term|charleston\ pass\ benefit\ per\ term|charleston\ pass\ benefits\ per\ term|join\ charleston\ pass\ benefit|join\ charleston\ pass\ benefits|try\ charleston\ pass\ benefit|try\ charleston\ pass\ benefits|book\ charleston\ pass\ benefit|book\ charleston\ pass\ benefits|reserve\ charleston\ pass\ benefit|reserve\ charleston\ pass\ benefits|schedule\ charleston\ pass\ benefit|schedule\ charleston\ pass\ benefits|attend\ charleston\ pass\ benefit|attend\ charleston\ pass\ benefits|charleston\ pass\ benefit\ \&\ prizes|charleston\ pass\ benefits\ \&\ prizes|charleston\ pass\ benefit\ \+\ prizes|charleston\ pass\ benefits\ \+\ prizes|charleston\ pass\ benefit\ \&\ gifts|charleston\ pass\ benefits\ \&\ gifts|charleston\ pass\ benefit\ \+\ gifts|charleston\ pass\ benefits\ \+\ gifts|charleston\ pass\ benefit\ \&\ treats|charleston\ pass\ benefits\ \&\ treats|charleston\ pass\ benefit\ \+\ treats|charleston\ pass\ benefits\ \+\ treats|〔charleston\ pass\ benefit〕|〔charleston\ pass\ benefits〕|『charleston\ pass\ benefit』|『charleston\ pass\ benefits』|charleston\ pass\ benefit_|charleston\ pass\ benefits_|charleston\ pass\ benefit>|charleston\ pass\ benefits>|our\ weekly\ charleston\ pass\ benefit|our\ weekly\ charleston\ pass\ benefits|our\ monthly\ charleston\ pass\ benefit|our\ monthly\ charleston\ pass\ benefits|charleston\ pass\ benefits\ of\ \$75|weekly\ charleston\ pass\ benefits\ package|charleston\ pass\ benefit\ for\ casual\ staff|charleston\ pass\ benefits\ for\ casual\ staff|charleston\ pass\ benefit\ for\ agency\ staff|charleston\ pass\ benefits\ for\ agency\ staff|charleston\ pass\ benefit\ for\ associates|charleston\ pass\ benefits\ for\ associates|charleston\ pass\ benefit\ for\ consultants|charleston\ pass\ benefits\ for\ consultants|charleston\ pass\ benefit\ for\ bar\ staff|charleston\ pass\ benefits\ for\ bar\ staff|charleston\ pass\ benefit\ for\ leadership|charleston\ pass\ benefits\ for\ leadership|charleston\ pass\ benefit\ for\ supervisors|charleston\ pass\ benefits\ for\ supervisors|charleston\ pass\ benefit\ of\ 200\ dollars|charleston\ pass\ benefits\ of\ 200\ dollars|charleston\ pass\ benefit\ for\ employees\ only|charleston\ pass\ benefits\ for\ employees\ only|charleston\ pass\ benefit\ up\ to\ \$50|charleston\ pass\ benefits\ up\ to\ \$50|charleston\ pass\ benefit\ \$50|charleston\ pass\ benefits\ \$50|charleston\ pass\ benefit\ \-\ free|charleston\ pass\ benefits\ \-\ free|charleston\ pass\ benefit\ starting\ now|charleston\ pass\ benefits\ starting\ now|unlimited\ charleston\ pass\ benefit|unlimited\ charleston\ pass\ benefits|unlimited\ charleston\ pass\ benefit\ program|full\ charleston\ pass\ benefit|full\ charleston\ pass\ benefits|full\ charleston\ pass\ benefit\ program|comprehensive\ charleston\ pass\ benefit|comprehensive\ charleston\ pass\ benefits|comprehensive\ charleston\ pass\ benefit\ program|onsite\ charleston\ pass\ benefit|onsite\ charleston\ pass\ benefits|onsite\ charleston\ pass\ benefit\ program|on\-site\ charleston\ pass\ benefit|on\-site\ charleston\ pass\ benefits|on\-site\ charleston\ pass\ benefit\ program|charleston\ pass\ benefit\ programme|charleston\ pass\ benefits\ programme|charleston\ pass\ benefit\ programmes|charleston\ pass\ benefit\ \(annual\)|charleston\ pass\ benefits\ \(annual\)|charleston\ pass\ benefit\ covered|charleston\ pass\ benefits\ covered|charleston\ pass\ benefit\ upon\ joining|charleston\ pass\ benefits\ upon\ joining|charleston\ pass\ benefit\ on\ joining|charleston\ pass\ benefit\ when\ you\ join|charleston\ pass\ benefit\ program:|charleston\ pass\ benefit\ program\?|charleston\ pass\ benefits\ program:|\*\*charleston\ pass\ benefit\ program\*\*|\*charleston\ pass\ benefit\ program\*|charleston\ pass\ benefit\ deals|charleston\ pass\ benefit\ offers|charleston\ pass\ benefits\ deals|charleston\ pass\ benefits\ offers|charleston\ pass\ benefit\ included\?|charleston\ pass\ benefits\ included\?|charleston\ passes\ benefit|charleston\ passes\ benefits|charleston\ pass\ benefit\ guaranteed|charleston\ pass\ benefits\ guaranteed|charleston\ pass\ benefit\ on\ us|charleston\ pass\ benefits\ on\ us|charleston\ pass\ benefit\ too|charleston\ pass\ benefits\ too|charleston\ pass\ benefit\ in\ pay|charleston\ pass\ benefits\ in\ pay|charleston\ pass\ benefit\ \(level\ 2\)|charleston\ pass\ benefits\ \(level\ 2\)|charleston\ pass\ benefit\ level\ 2|charleston\ pass\ benefits\ level\ 2|charleston\ pass\ benefit\ \(level\ 3\)|charleston\ pass\ benefit\ level\ 3|charleston\ pass\ benefit\ \(optional\)|charleston\ pass\ benefits\ \(optional\)|charleston\ pass\ benefit\ \(voluntary\)|charleston\ pass\ benefits\ \(voluntary\)|charleston\ pass\ benefit\ \(elective\)|charleston\ pass\ benefits\ \(elective\)|charleston\ pass\ benefit\ \(extra\)|charleston\ pass\ benefits\ \(extra\)|charleston\ pass\ benefit\ \(bonus\)|charleston\ pass\ benefits\ \(bonus\)|charleston\ pass\ benefit\ \(additional\)|charleston\ pass\ benefits\ \(additional\)|charleston\ pass\ benefit\ \(available\)|charleston\ pass\ benefits\ \(available\)|charleston\ pass\ benefit\ \(offered\)|charleston\ pass\ benefits\ \(offered\)|charleston\ pass\ benefit\ \(provided\)|charleston\ pass\ benefits\ \(provided\)|charleston\ pass\ benefit\ \(complimentary\)|charleston\ pass\ benefits\ \(complimentary\)|charleston\ pass\ benefit\ \(free\ of\ charge\)|charleston\ pass\ benefits\ \(free\ of\ charge\)|charleston\ pass\ benefit\ \(at\ no\ cost\)|charleston\ pass\ benefits\ \(at\ no\ cost\)|charleston\ pass\ benefit\ \(where\ applicable\)|charleston\ pass\ benefits\ \(where\ applicable\)|charleston\ pass\ benefit\ \(subject\ to\ availability\)|charleston\ pass\ benefits\ \(subject\ to\ availability\)|charleston\ pass\ benefit\ \(terms\ apply\)|charleston\ pass\ benefits\ \(terms\ apply\)|charleston\ pass\ benefit\ optional|charleston\ pass\ benefits\ optional|optional\ charleston\ pass\ benefit|optional\ charleston\ pass\ benefits|charleston\ pass\ optional\ benefit|charleston\ pass\ optional\ benefits|charleston\ pass\ benefit\ as\ an\ extra|charleston\ pass\ benefits\ as\ an\ extra|charleston\ pass\ benefit\ as\ a\ bonus|charleston\ pass\ benefits\ as\ a\ bonus|charleston\ pass\ benefit\ where\ applicable|charleston\ pass\ benefits\ where\ applicable|charleston\ pass\ benefit\ subject\ to\ availability|charleston\ pass\ benefits\ subject\ to\ availability|charleston\ pass\ benefit\ terms\ apply|charleston\ pass\ benefits\ terms\ apply|charleston\ pass\ benefit\ at\ no\ extra\ cost|charleston\ pass\ benefits\ at\ no\ extra\ cost|charleston\ pass\ benefit\ free\ of\ charge|charleston\ pass\ benefits\ free\ of\ charge|charleston\ pass\ benefit\ at\ no\ charge|charleston\ pass\ benefits\ at\ no\ charge|charleston\ pass\ benefit\ as\ part\ of\ compensation|charleston\ pass\ benefits\ as\ part\ of\ compensation|charleston\ pass\ benefit\ available\ now|charleston\ pass\ benefits\ available\ now|charleston\ pass\ benefit\ to\ employees|charleston\ pass\ benefits\ to\ employees|charleston\ pass\ benefit\ offering|charleston\ pass\ benefits\ offering|charleston\ pass\ benefit\ as\ well|charleston\ pass\ benefits\ as\ well|charleston\ pass\ benefit\ daily|charleston\ pass\ benefits\ daily|charleston\ pass\ benefit\ at\ work|charleston\ pass\ benefits\ at\ work|charleston\ pass\ benefit\ on\ site|charleston\ pass\ benefits\ on\ site|charleston\ pass\ benefit\ program\ at\ work|charleston\ pass\ benefit\ program\ on\ site|charleston\ pass\ benefit—included|charleston\ pass\ benefits—included|charleston\ pass\ benefit\ \&\ program|charleston\ pass\ benefits\ \&\ program|charleston\ pass\ benefit\ \(no\ cost\)|charleston\ pass\ benefits\ \(no\ cost\)|charleston\ pass\ benefit\ for\ the\ season|charleston\ pass\ benefits\ for\ the\ season|charleston\ pass\ benefit\ annual|charleston\ pass\ benefits\ annual|eligible\ for\ charleston\ pass\ benefit|eligible\ for\ charleston\ pass\ benefits|charleston\ pass\ benefit\ eligible|charleston\ pass\ benefits\ eligible|free\ charleston\ pass\ benefit\ \(optional\)|free\ charleston\ pass\ benefits\ \(optional\)|charleston\ pass\ benefit\ \(perk\)|charleston\ pass\ benefits\ \(perk\)|charleston\ pass\ benefit\ \(yearly\)|charleston\ pass\ benefits\ \(yearly\)|charleston\ pass\ benefit\ \(seasonal\)|charleston\ pass\ benefits\ \(seasonal\)|charleston\ pass\ benefit\ \(unlimited\)|charleston\ pass\ benefits\ \(unlimited\)|charleston\ pass\ benefit\ \(for\ all\)|charleston\ pass\ benefits\ \(for\ all\)|charleston\ pass\ benefit\ \(season\)|charleston\ pass\ benefits\ \(season\)|charleston\ pass\ benefit\ for\ cousin|charleston\ pass\ benefits\ for\ cousin|charleston\ pass\ benefit\ for\ son|charleston\ pass\ benefits\ for\ son|charleston\ pass\ benefit\ for\ daughter|charleston\ pass\ benefits\ for\ daughter|charleston\ pass\ benefit\ for\ brother|charleston\ pass\ benefits\ for\ brother|charleston\ pass\ benefit\ for\ sister|charleston\ pass\ benefits\ for\ sister|charleston\ pass\ benefit\ for\ husband|charleston\ pass\ benefits\ for\ husband|charleston\ pass\ benefit\ for\ wife|charleston\ pass\ benefits\ for\ wife|charleston\ pass\ benefit\ for\ niece|charleston\ pass\ benefits\ for\ niece|charleston\ pass\ benefit\ for\ nephew|charleston\ pass\ benefits\ for\ nephew|charleston\ pass\ benefit\ for\ uncle|charleston\ pass\ benefits\ for\ uncle|charleston\ pass\ benefit\ for\ aunt|charleston\ pass\ benefits\ for\ aunt|charleston\ pass\ benefit\ for\ grandchild|charleston\ pass\ benefits\ for\ grandchild|charleston\ pass\ benefit\ for\ sibling|charleston\ pass\ benefits\ for\ sibling|charleston\ pass\ benefit\ for\ parent|charleston\ pass\ benefits\ for\ parent|charleston\ pass\ benefit\ for\ mother|charleston\ pass\ benefits\ for\ mother|charleston\ pass\ benefit\ for\ father|charleston\ pass\ benefits\ for\ father|charleston\ pass\ benefit\ for\ child|charleston\ pass\ benefits\ for\ child|charleston\ pass\ benefit\ for\ spouse|charleston\ pass\ benefits\ for\ spouse|charleston\ pass\ benefit\ for\ partner|charleston\ pass\ benefits\ for\ partner|charleston\ pass\ benefit\ for\ dependent|charleston\ pass\ benefits\ for\ dependent|charleston\ pass\ benefit\ for\ retiree|charleston\ pass\ benefits\ for\ retiree|charleston\ pass\ benefit\ for\ veteran|charleston\ pass\ benefits\ for\ veteran|charleston\ pass\ benefit\ for\ senior|charleston\ pass\ benefits\ for\ senior|charleston\ pass\ benefit\ for\ grandparent|charleston\ pass\ benefits\ for\ grandparent|charleston\ pass\ benefit\ for\ toddler|charleston\ pass\ benefits\ for\ toddler|charleston\ pass\ benefit\ for\ infant|charleston\ pass\ benefits\ for\ infant|charleston\ pass\ benefit\ for\ baby|charleston\ pass\ benefits\ for\ baby|charleston\ pass\ benefit\ for\ teen|charleston\ pass\ benefits\ for\ teen|charleston\ pass\ benefit\ for\ teenager|charleston\ pass\ benefits\ for\ teenager|charleston\ pass\ benefit\ for\ adult|charleston\ pass\ benefits\ for\ adult|charleston\ pass\ benefit\ for\ woman|charleston\ pass\ benefits\ for\ woman|charleston\ pass\ benefit\ for\ man|charleston\ pass\ benefits\ for\ man|charleston\ pass\ benefit\ for\ girl|charleston\ pass\ benefits\ for\ girl|charleston\ pass\ benefit\ for\ boy|charleston\ pass\ benefits\ for\ boy|charleston\ pass\ benefit\ for\ your\ family|charleston\ pass\ benefits\ for\ your\ family|charleston\ pass\ benefit\ for\ family|charleston\ pass\ benefits\ for\ family|charleston\ pass\ benefit\ for\ your\ friends|charleston\ pass\ benefits\ for\ your\ friends|charleston\ pass\ benefit\ program\ included|charleston\ pass\ benefits\ program\ included|charleston\ pass\ benefit\ package\ included|charleston\ pass\ benefits\ package\ included|charleston\ pass\ benefit\ plan\ included|charleston\ pass\ benefits\ plan\ included|charleston\ pass\ benefit\ for\ coworkers|charleston\ pass\ benefits\ for\ coworkers|charleston\ pass\ benefit\ for\ co\-workers|charleston\ pass\ benefits\ for\ co\-workers|charleston\ pass\ benefit\ for\ coworker|charleston\ pass\ benefits\ for\ coworker|charleston\ pass\ benefit\ tomorrow|charleston\ pass\ benefits\ tomorrow|charleston\ pass\ benefit\ forever|charleston\ pass\ benefits\ forever|charleston\ pass\ benefit\ plus|charleston\ pass\ benefits\ plus|charleston\ pass\ benefit\ tonight|charleston\ pass\ benefits\ tonight|charleston\ pass\ benefit\ always|charleston\ pass\ benefits\ always|charleston\ pass\ benefit\ gym|charleston\ pass\ benefits\ gym|charleston\ pass\ benefit\ \(gym\)|charleston\ pass\ benefits\ \(gym\)|charleston\ pass\ benefit\ for\ friend|charleston\ pass\ benefits\ for\ friend|charleston\ pass\ benefit\ for\ friends|charleston\ pass\ benefits\ for\ friends|charleston\ pass\ benefit\ for\ grandma|charleston\ pass\ benefits\ for\ grandma|charleston\ pass\ benefit\ for\ grandpa|charleston\ pass\ benefits\ for\ grandpa|charleston\ pass\ benefit\ for\ roommate|charleston\ pass\ benefits\ for\ roommate|charleston\ pass\ benefit\ for\ boyfriend|charleston\ pass\ benefits\ for\ boyfriend|charleston\ pass\ benefit\ for\ girlfriend|charleston\ pass\ benefits\ for\ girlfriend|charleston\ pass\ benefit\ of\ \$650|charleston\ pass\ benefits\ of\ \$650|charleston\ pass\ benefit\ worth\ \$650|charleston\ pass\ benefits\ worth\ \$650|charleston\ pass\ benefit\ up\ to\ \$650|charleston\ pass\ benefits\ up\ to\ \$650|charleston\ pass\ benefit\ \$650|charleston\ pass\ benefits\ \$650|charleston\ pass\ benefit\ of\ \$750|charleston\ pass\ benefits\ of\ \$750|charleston\ pass\ benefit\ worth\ \$750|charleston\ pass\ benefits\ worth\ \$750|charleston\ pass\ benefit\ up\ to\ \$750|charleston\ pass\ benefits\ up\ to\ \$750|charleston\ pass\ benefit\ \$750|charleston\ pass\ benefits\ \$750|charleston\ pass\ benefit\ of\ \$850|charleston\ pass\ benefits\ of\ \$850|charleston\ pass\ benefit\ worth\ \$850|charleston\ pass\ benefits\ worth\ \$850|charleston\ pass\ benefit\ up\ to\ \$850|charleston\ pass\ benefits\ up\ to\ \$850|charleston\ pass\ benefit\ \$850|charleston\ pass\ benefits\ \$850|charleston\ pass\ benefit\ \(pool\)|charleston\ pass\ benefits\ \(pool\)|charleston\ pass\ benefit\ \(court\)|charleston\ pass\ benefits\ \(court\)|charleston\ pass\ benefit\ \(field\)|charleston\ pass\ benefits\ \(field\)|charleston\ pass\ benefit\ \(track\)|charleston\ pass\ benefits\ \(track\)|charleston\ pass\ benefit\ \(rink\)|charleston\ pass\ benefits\ \(rink\)|charleston\ pass\ benefit\ \(studio\)|charleston\ pass\ benefits\ \(studio\)|charleston\ pass\ benefit"|charleston\ pass\ benefits"|charleston\ pass\ benefit'|charleston\ pass\ benefits'|charleston\ pass\ benefit\]|charleston\ pass\ benefits\]|charleston\ pass\ benefit\}|charleston\ pass\ benefits\}|charleston\ pass\ benefit”|charleston\ pass\ benefits”|charleston\ pass\ benefit’|charleston\ pass\ benefits’|charleston\ pass\ benefit»|charleston\ pass\ benefits»|employer\ charleston\ pass\ benefit|employer\ charleston\ pass\ benefits|charleston\ pass\ benefit\ paid|charleston\ pass\ benefits\ paid|charleston\ pass\ benefit\ quarterly|charleston\ pass\ benefits\ quarterly|charleston\ pass\ benefit\ 2x\ a\ month|charleston\ pass\ benefits\ 2x\ a\ month|charleston\ pass\ benefit\ 2x\ per\ month|charleston\ pass\ benefits\ 2x\ per\ month|charleston\ pass\ benefit\ 2x\ monthly|charleston\ pass\ benefits\ 2x\ monthly|\-\ charleston\ pass\ benefit|\-\ charleston\ pass\ benefits|•\ charleston\ pass\ benefit|•\ charleston\ pass\ benefits|·\ charleston\ pass\ benefit|·\ charleston\ pass\ benefits|charleston\ pass\ benefit\ —|charleston\ pass\ benefits\ —|charleston\ pass\ benefit\ •|charleston\ pass\ benefits\ •|charleston\ pass\ benefit\ \(sauna\)|charleston\ pass\ benefits\ \(sauna\)|charleston\ pass\ benefit\ \(spa\)|charleston\ pass\ benefits\ \(spa\)|charleston\ pass\ benefit\ sauna|charleston\ pass\ benefits\ sauna|charleston\ pass\ benefit\ spa|charleston\ pass\ benefits\ spa|charleston\ pass\ benefit\ for\ pets|charleston\ pass\ benefits\ for\ pets|charleston\ pass\ benefit\ for\ pet|charleston\ pass\ benefits\ for\ pet|charleston\ pass\ benefit\ plus\ perks|charleston\ pass\ benefits\ plus\ perks|charleston\ pass\ benefit\ plus\ benefits|charleston\ pass\ benefits\ plus\ benefits|charleston\ pass\ benefit\ plus\ extras|charleston\ pass\ benefits\ plus\ extras|charleston\ pass\ benefit\ plus\ rewards|charleston\ pass\ benefits\ plus\ rewards|charleston\ pass\ benefit\ plus\ bonuses|charleston\ pass\ benefits\ plus\ bonuses|charleston\ pass\ benefit\ of\ \$450|charleston\ pass\ benefits\ of\ \$450|charleston\ pass\ benefit\ worth\ \$450|charleston\ pass\ benefits\ worth\ \$450|charleston\ pass\ benefit\ up\ to\ \$450|charleston\ pass\ benefits\ up\ to\ \$450|charleston\ pass\ benefit\ \$450|charleston\ pass\ benefits\ \$450|charleston\ pass\ benefit\ of\ \$550|charleston\ pass\ benefits\ of\ \$550|charleston\ pass\ benefit\ worth\ \$550|charleston\ pass\ benefits\ worth\ \$550|charleston\ pass\ benefit\ up\ to\ \$550|charleston\ pass\ benefits\ up\ to\ \$550|charleston\ pass\ benefit\ \$550|charleston\ pass\ benefits\ \$550|charleston\ pass\ benefit\ of\ \$350|charleston\ pass\ benefits\ of\ \$350|charleston\ pass\ benefit\ worth\ \$350|charleston\ pass\ benefits\ worth\ \$350|charleston\ pass\ benefit\ up\ to\ \$350|charleston\ pass\ benefits\ up\ to\ \$350|charleston\ pass\ benefit\ \$350|charleston\ pass\ benefits\ \$350|\$350\ charleston\ pass\ benefit|\$350\ charleston\ pass\ benefits|up\ to\ \$350\ charleston\ pass\ benefit|up\ to\ \$350\ charleston\ pass\ benefits|charleston\ pass\ benefit\ of\ \$1050|charleston\ pass\ benefits\ of\ \$1050|charleston\ pass\ benefit\ worth\ \$1050|charleston\ pass\ benefits\ worth\ \$1050|charleston\ pass\ benefit\ up\ to\ \$1050|charleston\ pass\ benefits\ up\ to\ \$1050|charleston\ pass\ benefit\ \$1050|charleston\ pass\ benefits\ \$1050|\$1050\ charleston\ pass\ benefit|\$1050\ charleston\ pass\ benefits|up\ to\ \$1050\ charleston\ pass\ benefit|up\ to\ \$1050\ charleston\ pass\ benefits|charleston\ pass\ benefit\ for\ dogs|charleston\ pass\ benefits\ for\ dogs|charleston\ pass\ benefit\ for\ cats|charleston\ pass\ benefits\ for\ cats|charleston\ pass\ benefit\ for\ pet\ owners|charleston\ pass\ benefits\ for\ pet\ owners|charleston\ pass\ benefit\ \(dogs\)|charleston\ pass\ benefits\ \(dogs\)|charleston\ pass\ benefit\ \(cats\)|charleston\ pass\ benefits\ \(cats\)|charleston\ pass\ benefit\ 3x\ a\ month|charleston\ pass\ benefits\ 3x\ a\ month|charleston\ pass\ benefit\ 3x\ per\ month|charleston\ pass\ benefits\ 3x\ per\ month|charleston\ pass\ benefit\ 3x\ monthly|charleston\ pass\ benefits\ 3x\ monthly|charleston\ pass\ benefit\ twice\ per\ month|charleston\ pass\ benefits\ twice\ per\ month|charleston\ pass\ benefit\ once\ per\ month|charleston\ pass\ benefits\ once\ per\ month|charleston\ pass\ benefit\ for\ teams|charleston\ pass\ benefits\ for\ teams|charleston\ pass\ benefit\ for\ the\ teams|charleston\ pass\ benefits\ for\ the\ teams|charleston\ pass\ benefit\ payment|charleston\ pass\ benefits\ payment|charleston\ pass\ benefit\ payments|charleston\ pass\ benefits\ payments|charleston\ pass\ benefit\ contribution|charleston\ pass\ benefits\ contribution|charleston\ pass\ benefit\ contributions|charleston\ pass\ benefits\ contributions|charleston\ pass\ benefit\ program\ \$400|charleston\ pass\ benefits\ program\ \$400|charleston\ pass\ benefit\ package\ \$400|charleston\ pass\ benefits\ package\ \$400|charleston\ pass\ benefit\ plan\ \$400|charleston\ pass\ benefits\ plan\ \$400|charleston\ pass\ benefit\ program\ worth\ \$400|charleston\ pass\ benefits\ program\ worth\ \$400|charleston\ pass\ benefit\ package\ worth\ \$400|charleston\ pass\ benefits\ package\ worth\ \$400|free\ charleston\ pass\ benefit\ \$400|free\ charleston\ pass\ benefits\ \$400|charleston\ pass\ benefit\ for\ staff\?|charleston\ pass\ benefits\ for\ staff\?|charleston\ pass\ benefit\ for\ employees\?|charleston\ pass\ benefits\ for\ employees\?|charleston\ pass\ benefit\ for\ staff:|charleston\ pass\ benefits\ for\ staff:|charleston\ pass\ benefit\ for\ employees:|charleston\ pass\ benefits\ for\ employees:|charleston\ pass\ benefit\ for\ team\?|charleston\ pass\ benefits\ for\ team\?|charleston\ pass\ benefit\ for\ teams\?|charleston\ pass\ benefits\ for\ teams\?|charleston\ pass\ benefits\ for\ directors|charleston\ pass\ benefits\ on\ joining|the\ charleston\ pass\ benefits\ for\ employees|charleston\ pass\ benefits\ package\ provided|charleston\ pass\ benefits\ for\ gig\ workers|charleston\ pass\ benefits\ worth\ \$200|charleston\ pass\ benefits\ program\ on\ site|charleston\ pass\ benefit\ \$250|charleston\ pass\ benefit\ for\ ferrets|charleston\ pass\ benefits\ for\ ferrets|charleston\ pass\ benefit\ administration|charleston\ pass\ benefits\ administration|charleston\ pass\ benefit\ provided\ monthly|charleston\ pass\ benefits\ provided\ monthly|charleston\ pass\ benefits\ for\ nurses|charleston\ pass\ benefits\ for\ drivers|charleston\ pass\ benefit\ for\ all\ nurses|charleston\ pass\ benefits\ for\ all\ nurses|charleston\ pass\ benefit\ of\ \$12345|charleston\ pass\ benefits\ of\ \$12345|charleston\ pass\ benefit\ worth\ \$12345|charleston\ pass\ benefits\ worth\ \$12345|charleston\ pass\ benefit\ up\ to\ \$12345|charleston\ pass\ benefits\ up\ to\ \$12345|charleston\ pass\ benefit\ \$12345|charleston\ pass\ benefits\ \$12345|\$12345\ charleston\ pass\ benefit|\$12345\ charleston\ pass\ benefits|up\ to\ \$12345\ charleston\ pass\ benefit|up\ to\ \$12345\ charleston\ pass\ benefits|a\ charleston\-pass\-benefits|a\ charleston\-pass\-benefit\ program|a\ charleston\-pass\-benefits\ program|a\ charleston\-pass\-benefit\ plan|a\ charleston\-pass\-benefits\ plan|a\ charleston\-pass\-benefit\ package|a\ charleston\-pass\-benefits\ package|the\ charleston\-pass\-benefit\ program|the\ charleston\-pass\-benefits\ program|the\ charleston\-pass\-benefit\ plan|the\ charleston\-pass\-benefits\ plan|the\ charleston\-pass\-benefit\ package|the\ charleston\-pass\-benefits\ package|complimentary\ charleston\ pass\ benefit\ for\ volunteers|complimentary\ charleston\ pass\ benefits\ for\ volunteers|complimentary\ charleston\ pass\ benefit\ for\ dependents|complimentary\ charleston\ pass\ benefits\ for\ dependents|complimentary\ charleston\ pass\ benefit\ for\ staff|complimentary\ charleston\ pass\ benefits\ for\ staff|complimentary\ charleston\ pass\ benefit\ for\ employees|complimentary\ charleston\ pass\ benefits\ for\ employees|complimentary\ charleston\-pass\-benefit|complimentary\ charleston\-pass\-benefits|yearly\ charleston\ pass\ benefit\ for\ volunteers|yearly\ charleston\ pass\ benefits\ for\ volunteers|yearly\ charleston\ pass\ benefit\ for\ dependents|yearly\ charleston\ pass\ benefits\ for\ dependents|yearly\ charleston\ pass\ benefit\ for\ staff|yearly\ charleston\ pass\ benefits\ for\ staff|yearly\ charleston\ pass\ benefit\ for\ employees|yearly\ charleston\ pass\ benefits\ for\ employees|yearly\ charleston\-pass\-benefit|yearly\ charleston\-pass\-benefits|charleston\ pass\ benefit\ for\ all\ volunteers|charleston\ pass\ benefits\ for\ all\ volunteers|charleston\ pass\ benefit\ for\ all\ dependents|charleston\ pass\ benefits\ for\ all\ dependents|charleston\ pass\ benefit\ program\ for\ volunteers|charleston\ pass\ benefits\ program\ for\ volunteers|charleston\ pass\ benefit\ program\ for\ dependents|charleston\ pass\ benefits\ program\ for\ dependents|charleston\ pass\ benefit\ plan\ for\ volunteers|charleston\ pass\ benefits\ plan\ for\ volunteers|charleston\ pass\ benefit\ plan\ for\ dependents|charleston\ pass\ benefits\ plan\ for\ dependents|the\ charleston\ pass\-benefit|free\ charleston\-pass\-benefit|free\ charleston\-pass\-benefits|monthly\ charleston\-pass\-benefit|monthly\ charleston\-pass\-benefits|our\ charleston\-pass\-benefit|our\ charleston\-pass\-benefits|your\ charleston\-pass\-benefit|your\ charleston\-pass\-benefits|with\ charleston\-pass\-benefit|with\ charleston\-pass\-benefits|includes\ charleston\-pass\-benefit|includes\ charleston\-pass\-benefits|includes\ a\ charleston\-pass\-benefit|includes\ a\ charleston\-pass\-benefits|includes\ the\ charleston\-pass\-benefit|includes\ the\ charleston\-pass\-benefits|with\ a\ charleston\-pass\-benefit|with\ a\ charleston\-pass\-benefits|with\ the\ charleston\-pass\-benefit|with\ the\ charleston\-pass\-benefits|free\ charleston\ pass\-benefit|free\ charleston\ pass\-benefits|monthly\ charleston\ pass\-benefit|monthly\ charleston\ pass\-benefits|our\ charleston\ pass\-benefit|our\ charleston\ pass\-benefits|charleston\-pass\-benefit\ program|charleston\-pass\-benefits\ program|free\ charleston\-pass\-benefit\ program|monthly\ charleston\-pass\-benefit\ program|charleston\-pass\-benefit\ plan|charleston\-pass\-benefits\ plan|free\ charleston\-pass\-benefit\ plan|monthly\ charleston\-pass\-benefit\ plan|charleston\-pass\-benefit\ package|charleston\-pass\-benefits\ package|free\ charleston\-pass\-benefit\ package|monthly\ charleston\-pass\-benefit\ package|\(charleston\-pass\-benefit\)|\(charleston\-pass\-benefits\)|\(charleston\ pass\ benefits\)|\(charleston\-pass\ benefit\)|\(charleston\-pass\ benefits\)|charleston\-pass\-benefit\.\.\.|charleston\-pass\-benefits\.\.\.|excellent\ charleston\ pass\ benefit|excellent\ charleston\ pass\ benefits|excellent\ charleston\-pass\-benefit|excellent\ charleston\-pass\-benefits|generous\ charleston\-pass\-benefit|generous\ charleston\-pass\-benefits|a\ generous\ charleston\ pass\ benefit|a\ generous\ charleston\ pass\ benefits|a\ generous\ charleston\-pass\-benefit|a\ generous\ charleston\-pass\-benefits|the\ generous\ charleston\ pass\ benefit|the\ generous\ charleston\ pass\ benefits|the\ generous\ charleston\-pass\-benefit|the\ generous\ charleston\-pass\-benefits|great\ charleston\-pass\-benefit|great\ charleston\-pass\-benefits|fantastic\ charleston\ pass\ benefit|fantastic\ charleston\ pass\ benefits|fantastic\ charleston\-pass\-benefit|fantastic\ charleston\-pass\-benefits|amazing\ charleston\-pass\-benefit|amazing\ charleston\-pass\-benefits|superb\ charleston\ pass\ benefit|superb\ charleston\ pass\ benefits|superb\ charleston\-pass\-benefit|superb\ charleston\-pass\-benefits|outstanding\ charleston\-pass\-benefit|outstanding\ charleston\-pass\-benefits|incredible\ charleston\ pass\ benefit|incredible\ charleston\ pass\ benefits|incredible\ charleston\-pass\-benefit|incredible\ charleston\-pass\-benefits|charleston\ pass\ benefit\ provided\ to\ staff|charleston\ pass\ benefits\ provided\ to\ staff|charleston\ pass\ benefit\ provided\ to\ employees|charleston\ pass\ benefits\ provided\ to\ employees|charleston\ pass\ benefit\ provided\ to\ all\ staff|charleston\ pass\ benefits\ provided\ to\ all\ staff|charleston\ pass\ benefit\ provided\ to\ all\ employees|charleston\ pass\ benefits\ provided\ to\ all\ employees|charleston\ pass\ benefit\ on\ offer|charleston\ pass\ benefits\ on\ offer|charleston\ pass\ benefit\ after\ 30\ days|charleston\ pass\ benefits\ after\ 30\ days|charleston\ pass\ benefit\ after\ 60\ days|charleston\ pass\ benefits\ after\ 60\ days|charleston\ pass\ benefit\ after\ 90\ days|charleston\ pass\ benefits\ after\ 90\ days|charleston\ pass\ benefit\ after\ 3\ months|charleston\ pass\ benefits\ after\ 3\ months|charleston\ pass\ benefit\ after\ six\ months|charleston\ pass\ benefits\ after\ six\ months|charleston\ pass\ benefits\ worth\ \$500|charleston\ pass\ benefits\ worth\ \$100|charleston\ pass\ benefit\ valued\ at\ \$500|charleston\ pass\ benefits\ valued\ at\ \$500|charleston\ pass\ benefit\ worth\ 500|charleston\ pass\ benefits\ worth\ 500|charleston\ pass\ benefit\ worth\ 500\ dollars|charleston\ pass\ benefits\ worth\ 500\ dollars|a\ charleston\ pass\ benefit\ on\ offer|the\ charleston\ pass\ benefit\ on\ offer|charleston﻿pass﻿benefit|charleston﻿pass﻿benefits|charleston\ pass﻿benefit|charleston\ pass﻿benefits|charleston﻿pass\ benefit|plus\ a\ charleston\ pass\ benefit|plus\ a\ charleston\ pass\ benefits|plus\ a\ charleston\-pass\-benefit|plus\ a\ charleston\-pass\-benefits|also\ a\ charleston\ pass\ benefit|also\ a\ charleston\ pass\ benefits|also\ a\ charleston\-pass\-benefit|also\ a\ charleston\-pass\-benefits|plus\ the\ charleston\ pass\ benefit|plus\ the\ charleston\ pass\ benefits|plus\ the\ charleston\-pass\-benefit|plus\ the\ charleston\-pass\-benefits|also\ the\ charleston\ pass\ benefit|also\ the\ charleston\ pass\ benefits|also\ the\ charleston\-pass\-benefit|also\ the\ charleston\-pass\-benefits|plus\ charleston\-pass\-benefit|plus\ charleston\-pass\-benefits|also\ charleston\-pass\-benefit|also\ charleston\-pass\-benefits|charleston\ pass\ benefit\ worth\ up\ to\ \$500|charleston\ pass\ benefits\ worth\ up\ to\ \$500|charleston\ pass\ benefit\ worth\ up\ to\ \$100|charleston\ pass\ benefits\ worth\ up\ to\ \$100|charleston\ pass\ benefit\ worth\ up\ to\ \$250|charleston\ pass\ benefits\ worth\ up\ to\ \$250|charleston\ pass\ benefit\ worth\ up\ to\ \$1000|charleston\ pass\ benefits\ worth\ up\ to\ \$1000|charleston\ pass\ benefit\ worth\ up\ to\ 500\ dollars|charleston\ pass\ benefits\ worth\ up\ to\ 500\ dollars|charleston\ pass\ benefit\ on\ offer\ now|charleston\ pass\ benefits\ on\ offer\ now|charleston\ pass\ benefit\ after\ three\ months|charleston\ pass\ benefits\ after\ three\ months|charleston\ pass\ benefit\ after\ 6\ months|charleston\ pass\ benefits\ after\ 6\ months|charleston\ pass\ benefit\ after\ one\ year|charleston\ pass\ benefits\ after\ one\ year|charleston\ pass\ benefit\ after\ 1\ year|charleston\ pass\ benefits\ after\ 1\ year|charleston\ pass\ benefit\ after\ 12\ months|charleston\ pass\ benefits\ after\ 12\ months|charleston\ pass\ benefit\ from\ day\ 1|charleston\ pass\ benefits\ from\ day\ 1|charleston\ pass\ benefit\ starting\ day\ one|charleston\ pass\ benefits\ starting\ day\ one|charleston\ pass\ benefit\ after\ 90\ days\ of\ employment|charleston\ pass\ benefits\ after\ 90\ days\ of\ employment|charleston\ pass\ benefit\ provided\ to\ all\ team\ members|charleston\ pass\ benefits\ provided\ to\ all\ team\ members|charleston\ pass\ benefits\ for\ all\ team\ members|a\ charleston\ pass\ benefit\ worth\ \$500|the\ charleston\ pass\ benefit\ worth\ \$500|a\ charleston\ pass\ benefits\ on\ offer|the\ charleston\ pass\ benefits\ on\ offer|a\ charleston\ pass\ benefit\ on\ offer\ now|the\ charleston\ pass\ benefit\ on\ offer\ now|plus\ a\ charleston\ pass\ benefit\ program|also\ a\ charleston\ pass\ benefit\ program|charleston\ pass\ benefit\ program\ on\ offer|charleston\ pass\ benefits\ program\ on\ offer|charleston\ pass\ benefit\ perk\ on\ offer|charleston\ pass\ benefits\ perk\ on\ offer|charleston\ pass\ benefit\ etc|charleston\ pass\ benefits\ etc|charleston\ pass\ benefit\ etc\.|charleston\ pass\ benefits\ etc\.|charleston\ pass\ benefit\ provided!|charleston\ pass\ benefits\ provided!|charleston\ pass\ benefit\ as\ standard|charleston\ pass\ benefits\ as\ standard|charleston\ pass\ benefit\ included\ now|charleston\ pass\ benefits\ included\ now|charleston\ pass\ benefit\ included\ daily|charleston\ pass\ benefits\ included\ daily|charleston\ pass\ benefit\ included\ weekly|charleston\ pass\ benefits\ included\ weekly|charleston\ pass\ benefit\ included\ monthly|charleston\ pass\ benefits\ included\ monthly|charleston\ pass\ benefit\ included\ today|charleston\ pass\ benefits\ included\ today|charleston\ pass\ benefit\ provided\ now|charleston\ pass\ benefits\ provided\ now|charleston\ pass\ benefit\ provided\ daily|charleston\ pass\ benefits\ provided\ daily|charleston\ pass\ benefit\ provided\ today|charleston\ pass\ benefits\ provided\ today|a\ charleston\ pass\ benefit!|a\ charleston\ pass\ benefits!|the\ charleston\ pass\ benefit!|a\ charleston\ pass\ benefit\ included\ now|the\ charleston\ pass\ benefit\ included\ now|a\ charleston\ pass\ benefit\ etc|the\ charleston\ pass\ benefit\ etc|charleston\-pass\-benefit\ etc|charleston\-pass\-benefits\ etc|charleston\-pass\-benefit\ included\ now|charleston\-pass\-benefits\ included\ now|charleston\ pass\ benefit\ upon\ hire|charleston\ pass\ benefits\ upon\ hire|charleston\ pass\ benefit\ on\ hire|charleston\ pass\ benefits\ on\ hire|charleston\ pass\ benefit\ at\ hire|charleston\ pass\ benefits\ at\ hire|charleston\ pass\ benefit\ upon\ hiring|charleston\ pass\ benefits\ upon\ hiring|charleston\ pass\ benefit\ when\ hired|charleston\ pass\ benefits\ when\ hired|charleston\ pass\ benefit\ after\ hiring|charleston\ pass\ benefits\ after\ hiring|charleston\ pass\ benefit\ upon\ starting|charleston\ pass\ benefits\ upon\ starting|charleston\ pass\ benefit\ on\ starting|charleston\ pass\ benefits\ on\ starting|charleston\ pass\ benefit\ upon\ joining\ us|charleston\ pass\ benefits\ upon\ joining\ us|charleston\ pass\ benefit\ upon\ employment|charleston\ pass\ benefits\ upon\ employment|charleston\ pass\ benefit\ on\ employment|charleston\ pass\ benefits\ on\ employment|charleston\ pass\ benefit\ from\ hire|charleston\ pass\ benefits\ from\ hire|charleston\ pass\ benefit\ upon\ onboarding|charleston\ pass\ benefits\ upon\ onboarding|charleston\ pass\ benefit\ after\ onboarding|charleston\ pass\ benefits\ after\ onboarding|charleston\ pass\ benefit\ upon\ acceptance|charleston\ pass\ benefits\ upon\ acceptance|charleston\ pass\ benefit\ on\ acceptance|charleston\ pass\ benefits\ on\ acceptance|a\ charleston\ pass\ benefit\ upon\ hire|the\ charleston\ pass\ benefit\ upon\ hire|charleston\-pass\-benefit\ upon\ hire|charleston\-pass\-benefits\ upon\ hire|charleston\ pass\ benefit\ effective\ immediately|charleston\ pass\ benefits\ effective\ immediately|charleston\ pass\ benefit\ effective\ on\ hire|charleston\ pass\ benefits\ effective\ on\ hire|charleston\ pass\ benefit\ effective\ upon\ hire|charleston\ pass\ benefits\ effective\ upon\ hire|charleston\ pass\ benefit\ starting\ immediately|charleston\ pass\ benefits\ starting\ immediately|charleston\ pass\ benefit\ available\ immediately|charleston\ pass\ benefits\ available\ immediately|charleston\ pass\ benefit\ from\ the\ start|charleston\ pass\ benefits\ from\ the\ start|charleston\ pass\ benefit\ right\ away|charleston\ pass\ benefits\ right\ away|charleston\ pass\ benefit\ on\ day\ one|charleston\ pass\ benefits\ on\ day\ one|charleston\ pass\ benefit\ from\ your\ first\ day|charleston\ pass\ benefits\ from\ your\ first\ day|charleston\ pass\ benefit\ on\ your\ first\ day|charleston\ pass\ benefits\ on\ your\ first\ day|charleston\ pass\ benefit\ from\ your\ start\ date|charleston\ pass\ benefits\ from\ your\ start\ date|charleston\ pass\ benefit\ on\ your\ start\ date|charleston\ pass\ benefits\ on\ your\ start\ date|charleston\ pass\ benefit\ upon\ your\ start\ date|charleston\ pass\ benefits\ upon\ your\ start\ date|charleston\ pass\ benefit\ effective\ day\ one|charleston\ pass\ benefits\ effective\ day\ one|charleston\ pass\ benefit\ starting\ day\ 1|charleston\ pass\ benefits\ starting\ day\ 1|charleston\ pass\ benefit\ from\ the\ first\ day|charleston\ pass\ benefits\ from\ the\ first\ day|a\ charleston\ pass\ benefit\ effective\ immediately|the\ charleston\ pass\ benefit\ effective\ immediately|charleston\-pass\-benefit\ effective\ immediately|charleston\-pass\-benefits\ effective\ immediately|charleston\ pass\ benefit\ worth\ \$5001|charleston\ pass\ benefits\ worth\ \$5001|charleston\ pass\ benefit\ worth\ \$5002|redeem\ charleston\ pass\ benefit\ program|redeem\ charleston\ pass\ benefits\ program|redeem\ charleston\ pass\ benefit\ plan|charleston\ pass\ benefit\ program\ worth\ \$580|charleston\ pass\ benefits\ program\ worth\ \$580|charleston\ pass\ benefit\ plan\ worth\ \$580|festive\ charleston\ pass\ benefit|festive\ charleston\ pass\ benefits|festive\ charleston\ pass\ benefit\ program|charleston\ pass\ benefit\ opt\-in|charleston\ pass\ benefits\ opt\-in|charleston\ pass\ benefit\ opt\ in|charleston\ pass\ benefit\ subject\ to\ policy|charleston\ pass\ benefits\ subject\ to\ policy|charleston\ pass\ benefit\ \$999|charleston\ pass\ benefits\ \$999|charleston\ pass\ benefit\ worth\ \$999|the\ charleston\ pass\ benefit\ provided|the\ charleston\ pass\ benefits\ provided|claim\ charleston\ pass\ benefit\ program|charleston\ pass\ benefit\ program\ \$580|charleston\ pass\ benefit\ worth\ \$5001\.|charleston\ pass\ benefit\ for\ gig\-workers|charleston\ pass\ benefit\ for\ shift\-workers|charleston\ pass\ benefit\ program\ onsite|charleston\ pass\ benefits\ program\ onsite|charleston\ pass\ benefit\ plan\ onsite|charleston\ pass\ benefit\ package\ onsite|charleston\ pass\ benefit\ program\ on\-site|charleston\ pass\ benefits\ program\ on\-site|charleston\ pass\ benefit\ worth\ \$5003|charleston\ pass\ benefits\ worth\ \$5003|charleston\ pass\ benefit\ worth\ \$5004|charleston\ pass\ benefit\ worth\ having|charleston\ pass\ benefits\ worth\ having|charleston\ pass\ benefit\ \-\ program|charleston\ pass\ benefits\ \-\ program|charleston\ pass\ benefit\ —\ program|charleston\ pass\ benefits\ —\ program|charleston\ pass\ benefit\ \-\ plan|charleston\ pass\ benefit\ —\ plan|charleston\ pass\ benefit\ \-\ package|charleston\ pass\ benefit\ —\ included|charleston\ ﻿pass\ benefit|charleston\ ﻿\ pass\ benefit|charleston\ pass\ ﻿benefit|charleston\ pass\ ﻿\ benefits|charleston\ pass\ benefit﻿program|charleston\ pass\ benefits﻿program|charleston\ pass\ benefit​program|charleston\ pass\ benefit\ ​program|charleston\ pass\ benefit\ worth\ \$5003\.|charleston\ pass\ benefit\ program\ worth\ \$581|redeem\ charleston\ pass\ benefit\ package|claim\ charleston\ pass\ benefit\ plan|charleston\ pass\ benefit\ program\ hybrid|charleston\ pass\ benefit\ plan\ hybrid|charleston\ pass\ benefit\ worth\ \$5005|charleston\ pass\ benefits\ worth\ \$5005|charleston\ pass\ benefit\ worth\ \$5006|charleston\ pass\ benefit\ worth\ claiming|charleston\ pass\ benefits\ worth\ claiming|charleston\ pass\ benefit–included|charleston\ pass\ benefits–included|charleston\ pass\ benefit\ \-\ scheme|charleston\ pass\ benefit\ —\ scheme|charleston\ pass\ benefit\ \-\ policy|charleston\ pass\ benefit﻿plan|charleston\ pass\ benefits﻿plan|charleston\ pass\ benefit​plan|charleston\ pass\ benefit\ ​plan|charleston\ pass\ ﻿benefits|charleston\ pass\ benefit\ ﻿program|charleston\ pass\ benefits\ ﻿\ program|redeem\ charleston\ pass\ benefit\ scheme|claim\ charleston\ pass\ benefit\ package|charleston\ pass\ benefit\ program\ worth\ \$582|charleston\ pass\ benefit\ plan\ worth\ \$582|charleston\ pass\ benefit\ package\ hybrid|charleston\ pass\ benefits\ program\ hybrid|charleston\ pass\ benefit\ worth\ \$5005\.|charleston\ pass\ benefit\ worth\ \$5007|charleston\ pass\ benefits\ worth\ \$5007|charleston\ pass\ benefit\ worth\ \$5008|charleston\ pass\ benefit\ worth\ redeeming|charleston\ pass\ benefits\ worth\ redeeming|charleston\ pass\ benefit–scheme|charleston\ pass\ benefits–scheme|charleston\ pass\ benefit\ \-\ offer|charleston\ pass\ benefit\ —\ offer|charleston\ pass\ benefit\ \-\ perk|charleston\ pass\ benefit\ —\ perk|charleston\ pass\ benefit﻿package|charleston\ pass\ benefits﻿package|charleston\ pass\ benefit​package|charleston\ pass\ benefit\ ​package|charleston\ pass\ benefit\ ﻿package|charleston\ pass\ benefits\ ﻿\ package|redeem\ charleston\ pass\ benefits\ scheme|claim\ charleston\ pass\ benefits\ package|charleston\ pass\ benefit\ package\ worth\ \$583|charleston\ pass\ benefit\ scheme\ worth\ \$583|charleston\ pass\ benefit\ for\ temporary\ workers|charleston\ pass\ benefits\ for\ temporary\ workers|charleston\ pass\ benefit\ scheme\ hybrid|charleston\ pass\ benefits\ package\ hybrid|charleston\ pass\ benefit\ worth\ \$5007\.)[.!)]?$/.test(x));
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
  const t = normalizeWorkMode(commandText(body).replace(/\s+/g, m => /[^\S\uFEFF]/.test(m) ? " " : m).trim());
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
