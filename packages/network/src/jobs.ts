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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:spikeball\ pass\ benefit|spikeball\ pass\ benefit\ program|spikeball\ pass\ provided\ benefit|spikeball\ pass\ allowance\ benefit|spikeball\ pass\ stipend\ benefit|spikeball\ pass\ coverage\ benefit|spikeball\ pass\ perk\ benefit\ program|spikeball\ pass\ access\ benefit\ program|spikeball\ pass\ benefit\ provided|employee\ spikeball\ pass\ benefit|spikeball\ pass\ benefit\ program\ provided|spikeball\ pass\ benefits|spikeball\ pass\ benefit\ included|spikeball\ pass\ benefit\ package|includes\ spikeball\ pass\ benefit|free\ spikeball\ pass\ benefit|spikeball\ pass\ benefit\-program|spikeball\-pass\ benefit\-program|spikeball\ pass\ benefit\ plan|spikeball\ pass\ benefit\ offered|spikeball\ pass\ benefits\ program|spikeball\ pass\-benefit|spikeball\-pass\ benefit|spikeball\-pass\-benefit|spikeball\ pass\-benefit\ program|spikeball\ pass\ benefits\ package|employee\ spikeball\ pass\ benefits|spikeball\ pass\ benefits\ included|spikeball\-pass\ benefits|spikeball\ pass\ benefits\ plan|spikeball\ pass\ benefits\ offered|includes\ spikeball\ pass\ benefits|free\ spikeball\ pass\ benefits|a\ spikeball\ pass\ benefit|the\ spikeball\ pass\ benefit|\(spikeball\ pass\ benefit\)|spikeball\ pass\ benefit\?|spikeball\ pass\ benefit:|spikeball\ pass\ benefits\ program\ provided|spikeball–pass\ benefit|a\ spikeball\ pass\ benefits|the\ spikeball\ pass\ benefits|free\ spikeball\ pass\ benefits\ program|includes\ spikeball\ pass\ benefit\ program|free\ spikeball\ pass\ benefit\ program|spikeball\ pass\ benefit\ available|spikeball\ pass\ benefits\ available|employee\ spikeball\ pass\ benefits\ program|our\ spikeball\ pass\ benefit|with\ spikeball\ pass\ benefit|spikeball\ pass–benefit|spikeball\ pass\ benefit\ for\ employees|spikeball\ pass\ benefits\ for\ employees|spikeball\ pass\ benefit\ for\ all\ employees|spikeball\ pass\ benefit\ for\ staff|spikeball\ pass\ benefits\ for\ staff|spikeball\ pass\ benefit\ for\ all\ staff|spikeball\ pass\ benefits\ for\ all\ staff|spikeball—pass\ benefit|spikeball\ pass—benefit|spikeball—pass\ benefits|spikeball\ pass—benefits|spikeball–pass\ benefits|spikeball\ pass–benefits|spikeball\ pass\-benefits|spikeball\-pass\-benefits|spikeball\ pass\-benefits\ program|spikeball\-pass\ benefits\ program|spikeball\ pass\ benefits\ for\ all\ employees|spikeball\-pass\ benefit\ program|spikeball\-pass\ benefit\ plan|spikeball\-pass\ benefits\ plan|spikeball\ pass\ benefit\ programs|spikeball\ pass\ benefits\ programs|spikeball\ pass\ benefits\-program|spikeball–pass\ benefit\ program|spikeball—pass\ benefit\ program|a\ spikeball\ pass\ benefit\ program|the\ spikeball\ pass\ benefit\ program|a\ spikeball\ pass\ benefits\ program|spikeball–pass–benefit|spikeball–pass–benefits|spikeball—pass—benefit|spikeball\ pass\ benefit\ for\ team|spikeball\ pass\ benefits\ for\ team|spikeball\ pass\ benefit\ for\ the\ team|spikeball\ pass\ benefits\ for\ the\ team|including\ spikeball\ pass\ benefit|including\ spikeball\ pass\ benefits|includes\ a\ spikeball\ pass\ benefit|includes\ the\ spikeball\ pass\ benefit|including\ a\ spikeball\ pass\ benefit|including\ the\ spikeball\ pass\ benefit|your\ spikeball\ pass\ benefit|spikeball\ pass\ benefit\ packages|spikeball\ pass\ benefit\ plans|spikeball\ pass\ benefits\ packages|spikeball\ pass\ benefits\ plans|spikeball\ pass\ benefit\ for\ everyone|spikeball\ pass\ benefits\ for\ everyone|spikeball\ pass\ benefit\ for\ members|spikeball\ pass\ benefit\ for\ workers|spikeball—pass—benefits|spikeball\ pass\ benefit\ for\ team\ members|spikeball\ pass\ benefits\ for\ team\ members|spikeball\ pass\ benefit\ for\ colleagues|spikeball\ pass\ benefits\ for\ colleagues|spikeball\ pass\ benefit\ for\ teammates|spikeball\ pass\ benefits\ for\ teammates|spikeball\ pass\ benefits\ for\ workers|spikeball\ pass\ benefit\ for\ all\ workers|spikeball\ pass\ benefit\ for\ personnel|spikeball\ pass\ benefits\ for\ personnel|spikeball\ pass\ benefits\ for\ all\ workers|spikeball\ pass\ benefit\ for\ all\ teammates|spikeball\ pass\ benefit\ for\ all\ personnel|spikeball\ pass\ benefits\ for\ all\ members|spikeball\ pass\ benefit\ for\ all\ members|spikeball\ pass\ benefit\ program\ for\ employees|spikeball\ pass\ benefits\ program\ for\ employees|spikeball\ pass\ benefit\ plan\ for\ staff|spikeball\ pass\ benefits\ plan\ for\ staff|spikeball\ pass\ benefit\ program\ for\ staff|spikeball\ pass\ benefit\ plan\ for\ employees|spikeball\ pass\ benefits\ program\ for\ staff|spikeball\ pass\ benefits\ plan\ for\ employees|spikeball\ pass\ benefit\ for\ our\ staff|spikeball\ pass\ benefits\ for\ our\ staff|spikeball\ pass\ benefit\ for\ our\ team|spikeball\ pass\ benefits\ for\ our\ team|spikeball\ pass\ benefit\ for\ our\ employees|employee\ spikeball\ pass\ benefit\ program|employee\ spikeball\ pass\ benefit\ plan|employees\ spikeball\ pass\ benefit\ program|staff\ spikeball\ pass\ benefit\ program|monthly\ spikeball\ pass\ benefit|monthly\ spikeball\ pass\ benefits|monthly\ spikeball\ pass\ benefit\ program|monthly\ spikeball\ pass\ benefits\ program|monthly\ spikeball\ pass\ benefit\ plan|monthly\ spikeball\ pass\ benefits\ plan|free\ spikeball\ pass\ benefit\ plan|free\ spikeball\ pass\ benefits\ plan|spikeball\ pass\ benefit\ plan\ provided|spikeball\ pass\ benefits\ plan\ provided|spikeball\ pass\ benefit\ package\ provided|our\ spikeball\ pass\ benefits|spikeball\-pass\ benefit\ for\ staff|spikeball\-pass\ benefits\ for\ staff|spikeball\-pass\ benefit\ for\ employees|spikeball\-pass\ benefit\ for\ team|spikeball\-pass\ benefit\ for\ all\ employees|spikeball\-pass\ benefit\ for\ all\ staff|spikeball\ pass\ benefit\ for\ contractors|spikeball\ pass\ benefits\ for\ contractors|spikeball\ pass\ benefit\ scheme|spikeball\ pass\ benefits\ scheme|a\ spikeball\-pass\-benefit|a\ spikeball\-pass\ benefit|a\ spikeball\ pass\-benefit|the\ spikeball\-pass\-benefit|the\ spikeball\-pass\ benefits|the\ spikeball\ pass\-benefits|the\ spikeball\-pass\-benefits|spikeball\-pass\ benefits\ programs|spikeball\-pass\-benefits\ programs|spikeball\ pass\-benefits\ programs|annual\ spikeball\ pass\ benefit|annual\ spikeball\ pass\ benefits|annual\ spikeball\ pass\ benefit\ program|annual\ spikeball\ pass\ benefit\ plan|spikeball\ pass\ benefit\ for\ interns|spikeball\ pass\ benefits\ for\ interns|spikeball\ pass\ benefit\ program\ for\ interns|generous\ spikeball\ pass\ benefit|generous\ spikeball\ pass\ benefits|spikeball\ pass\ benefit\ for\ you|spikeball\ pass\ benefits\ for\ you|with\ a\ spikeball\ pass\ benefit|with\ a\ spikeball\ pass\ benefits|spikeball\ pass\ benefit\ program\ for\ team|spikeball\ pass\ benefits\ program\ for\ team|spikeball\ pass\ benefit\ plan\ for\ team|spikeball\ pass\ benefits\ plan\ for\ team|spikeball\ pass\ benefit\ program\ for\ the\ team|spikeball\ pass\ benefit\ plan\ for\ the\ team|spikeball\ pass\ benefit\ program\ for\ our\ team|spikeball\ pass\ benefit\ plan\ for\ our\ team|spikeball\ pass\ benefit\ package\ for\ team|spikeball\ pass\ benefits\ package\ for\ team|spikeball\ pass\ benefit\ programs\ for\ team|spikeball\ pass\ benefit\ plans\ for\ team|spikeball\ pass\ benefit\ for\ new\ hires|spikeball\ pass\ benefits\ for\ new\ hires|spikeball\ pass\ benefit\ program\ for\ new\ hires|quarterly\ spikeball\ pass\ benefit|quarterly\ spikeball\ pass\ benefits|quarterly\ spikeball\ pass\ benefit\ program|quarterly\ spikeball\ pass\ benefit\ plan|spikeball\ passs\ benefit|spikeball\ passs\ benefits|spikeball\ pass\ benefit\ monthly|spikeball\ pass\ benefits\ monthly|wellness\ spikeball\ pass\ benefit|spikeball\ pass\ benefit\.\.\.|spikeball\ pass\ benefit\ program\ for\ all\ employees|spikeball\ pass\ benefit\ plan\ for\ all\ staff|spikeball\ pass\ benefit\ package\ for\ employees|spikeball\ pass\ benefit\ program\ for\ contractors|spikeball\ pass\ benefit\ scheme\ for\ employees|spikeball\ pass\ benefit\ for\ all\ team\ members|spikeball\ pass\ benefit\ available\ for\ employees|spikeball\ pass\ benefit\ included\ for\ staff|spikeball\ pass\ benefit\ stipend|spikeball\ pass\ benefit\ of\ \$100|spikeball\ pass\ benefits\ program\ for\ all\ employees|spikeball\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ spikeball\ pass\ benefit|free\ monthly\ spikeball\ pass\ benefits|monthly\ free\ spikeball\ pass\ benefit|free\ weekly\ spikeball\ pass\ benefit|free\ annual\ spikeball\ pass\ benefit|free\ quarterly\ spikeball\ pass\ benefit|weekly\ spikeball\ pass\ benefit|weekly\ spikeball\ pass\ benefits|daily\ spikeball\ pass\ benefit|daily\ spikeball\ pass\ benefits|generous\ spikeball\ pass\ benefit\ program|generous\ spikeball\ pass\ benefits\ program|generous\ spikeball\ pass\ benefit\ plan|generous\ spikeball\ pass\ benefit\ package|monthly\ spikeball\ pass\ benefit\ package|monthly\ spikeball\ pass\ benefits\ package|annual\ spikeball\ pass\ benefit\ package|quarterly\ spikeball\ pass\ benefit\ package|weekly\ spikeball\ pass\ benefit\ package|monthly\ spikeball\ pass\ stipend\ benefit|spikeball\ pass\ benefit\ entitlement|spikeball\ pass\ benefits\ entitlement|spikeball\ pass\ benefit\ offer|spikeball\ pass\ benefits\ offer|spikeball\ pass\ benefit\ perk|spikeball\ pass\ benefits\ perk|spikeball\ pass\ benefit\ available\ for\ staff|spikeball\ pass\ benefit\ \(included\)|spikeball\ pass\ benefits\ \(included\)|free\ spikeball\ pass\ benefit\ for\ staff|free\ spikeball\ pass\ benefits\ for\ staff|free\ spikeball\ pass\ benefit\ for\ employees|free\ spikeball\ pass\ benefits\ for\ employees|free\ spikeball\ pass\ benefit\ for\ team|free\ spikeball\ pass\ benefit\ for\ all\ staff|free\ spikeball\ pass\ benefit\ for\ our\ staff|free\ spikeball\ pass\ benefit\ for\ our\ team|our\ spikeball\ pass\ benefit\ program|our\ spikeball\ pass\ benefits\ program|our\ spikeball\ pass\ benefit\ plan|our\ spikeball\ pass\ benefits\ plan|our\ spikeball\ pass\ benefit\ package|our\ spikeball\ pass\ benefits\ package|your\ spikeball\ pass\ benefit\ program|your\ spikeball\ pass\ benefit\ plan|spikeball\ pass\ benefit\ for\ remote\ staff|spikeball\ pass\ benefits\ for\ remote\ staff|spikeball\ pass\ benefit\ for\ remote\ employees|spikeball\ pass\ benefits\ for\ remote\ employees|spikeball\ pass\ benefit\ for\ remote\ team|spikeball\ pass\ benefit\ for\ remote\ workers|spikeball\ pass\ benefit\ for\ remote\ team\ members|remote\ spikeball\ pass\ benefit|remote\ spikeball\ pass\ benefits|remote\ spikeball\ pass\ benefit\ program|spikeball\ pass\ benefit\ for\ hybrid\ staff|spikeball\ pass\ benefit\ for\ hybrid\ employees|hybrid\ spikeball\ pass\ benefit|spikeball\ pass\ benefit\ for\ on\-site\ staff|staff\ spikeball\ pass\ benefit|staff\ spikeball\ pass\ benefits|spikeball\ pass\ benefit\ schemes|spikeball\ pass\ benefits\ schemes|spikeball\ pass\ benefit\ of\ \$50|spikeball\ pass\ benefits\ of\ \$50|spikeball\ pass\ benefit\ of\ \$25|spikeball\ pass\ benefit\ of\ \$200|monthly\ free\ spikeball\ pass\ benefits|free\ monthly\ spikeball\ pass\ benefit\ program|with\ spikeball\ pass\ benefits|with\ the\ spikeball\ pass\ benefit|with\ the\ spikeball\ pass\ benefits|our\ spikeball\ pass\ benefit\ for\ staff|our\ spikeball\ pass\ benefits\ for\ staff|our\ spikeball\ pass\ benefit\ for\ employees|our\ spikeball\ pass\ benefit\ for\ team|your\ spikeball\ pass\ benefit\ for\ staff|spikeball\ pass\ benefits\ provided|spikeball\ pass\ benefit\ provided\ for\ staff|weekly\ spikeball\ pass\ benefit\ program|weekly\ spikeball\ pass\ benefits\ program|weekly\ spikeball\ pass\ benefit\ plan|daily\ spikeball\ pass\ benefit\ program|spikeball\ pass\ benefit\ for\ part\-timers|spikeball\ pass\ benefits\ for\ part\-timers|spikeball\ pass\ benefit\ for\ part\-time\ staff|spikeball\ pass\ benefit\ for\ full\-time\ staff|complimentary\ spikeball\ pass\ benefit|complimentary\ spikeball\ pass\ benefits|spikeball\ pass\ benefit\ for\ vendors|spikeball\ pass\ benefits\ for\ vendors|spikeball\ pass\ benefit\ onsite|spikeball\ pass\ benefits\ onsite|spikeball\ pass\ benefit\ on\-site|spikeball\ pass\ benefit\ for\ seasonal\ staff|spikeball\ pass\ benefits\ for\ seasonal\ staff|spikeball\ pass\ benefit\ for\ temporary\ staff|spikeball\ pass\ benefits\ for\ temporary\ staff|spikeball\ pass\ benefit\ for\ contract\ staff|spikeball\ pass\ benefits\ for\ contract\ staff|spikeball\ pass\ benefits\ for\ on\-site\ staff|spikeball\ pass\ benefits\ for\ on\-site\ employees|spikeball\ pass\ benefits\ for\ hybrid\ staff|spikeball\ pass\ benefits\ for\ hybrid\ employees|spikeball\ pass\ benefit\ for\ hybrid\ team|spikeball\ pass\ benefits\ for\ hybrid\ team|spikeball\ pass\ benefits\ for\ remote\ workers|spikeball\ pass\ benefit\ for\ on\-site\ team|spikeball\ pass\ benefits\ for\ on\-site\ team|spikeball\ pass\ benefit\ for\ on\-site\ workers|spikeball\ pass\ benefits\ for\ on\-site\ workers|spikeball\ pass\ benefit\ included\ for\ everyone|spikeball\ pass\ benefits\ included\ for\ everyone|spikeball\ pass\ benefit\ \(free\)|spikeball\ pass\ benefits\ \(free\)|spikeball\ pass\ benefit\ for\ seasonal\ employees|spikeball\ pass\ benefit\ for\ temporary\ employees|seasonal\ spikeball\ pass\ benefit|temporary\ spikeball\ pass\ benefit|spikeball\ pass\ benefit\ for\ seasonal\ workers|spikeball\ pass\ benefits\ for\ seasonal\ workers|spikeball\ pass\ benefit\ for\ contract\ workers|spikeball\ pass\ benefits\ for\ contract\ workers|spikeball\ pass\ benefit\ for\ hybrid\ workers|spikeball\ pass\ benefits\ for\ hybrid\ workers|spikeball\ pass\ benefit\ options|spikeball\ pass\ benefits\ options|spikeball\ pass\ benefit\ option|spikeball\ pass\ benefit\ for\ volunteers|spikeball\ pass\ benefits\ for\ volunteers|spikeball\ pass\ benefits\?|spikeball\ pass\ benefits:|spikeball\ pass\ benefits\.|spikeball\ pass\ benefits!|spikeball\ pass\ benefits\)|spikeball\ pass\ benefit\ included\ for\ all|employees\ spikeball\ pass\ benefit|employees\ spikeball\ pass\ benefits|a\ spikeball\ pass\ benefit\ for\ employees|a\ spikeball\ pass\ benefit\ for\ staff|the\ spikeball\ pass\ benefit\ for\ employees|the\ spikeball\ pass\ benefit\ for\ staff|spikeball\ pass\ benefit\ for\ the\ whole\ team|spikeball\ pass\ benefits\ for\ the\ whole\ team|spikeball\ pass\ benefit\ for\ everybody|spikeball\ pass\ benefits\ for\ everybody|paid\ spikeball\ pass\ benefit|paid\ spikeball\ pass\ benefits|spikeball\ pass\ benefit\ reimbursement|spikeball\ pass\ benefits\ reimbursement|spikeball\ pass\ benefit\ for\ new\ staff|spikeball\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ spikeball\ pass\ benefit|includes\ generous\ spikeball\ pass\ benefit|spikeball\ pass\ benefit\ for\ new\ employees|spikeball\ pass\ benefits\ for\ new\ employees|spikeball\ pass\ benefit\ for\ all|spikeball\ pass\ benefits\ for\ all|spikeball\ pass\ benefit\ for\ the\ staff|spikeball\ pass\ benefits\ for\ the\ staff|spikeball\ pass\ benefit\ for\ the\ employees|spikeball\ pass\ benefits\ for\ the\ employees|spikeball\ pass\ benefit\ for\ people|spikeball\ pass\ benefits\ for\ people|spikeball\ pass\ benefit\ for\ the\ office|spikeball\ pass\ benefits\ for\ the\ office|offers\ spikeball\ pass\ benefit|offers\ spikeball\ pass\ benefits|spikeball\ pass\ benefit\ at\ no\ cost|spikeball\ pass\ benefits\ at\ no\ cost|spikeball\ pass\ benefit\ annually|spikeball\ pass\ benefits\ annually|spikeball\ pass\ benefit\ yearly|spikeball\ pass\ benefits\ yearly|spikeball\ pass\ benefit\ for\ staff\ members|spikeball\ pass\ benefits\ for\ staff\ members|spikeball\ pass\ benefit\ of\ \$75|spikeball\ pass\ benefit\ of\ \$150|spikeball\ pass\ benefit\ of\ \$1000|yearly\ spikeball\ pass\ benefit|yearly\ spikeball\ pass\ benefits|we\ offer\ a\ spikeball\ pass\ benefit|we\ offer\ spikeball\ pass\ benefit|spikeball\ pass\ benefit\ applies|spikeball\ pass\ benefits\ apply|spikeball\ pass\ benefit\ eligibility|spikeball\ pass\ benefits\ eligibility|spikeball\ pass\ benefit\ for\ freelancers|spikeball\ pass\ benefits\ for\ freelancers|spikeball\ pass\ benefit\ for\ gig\ workers|spikeball\ pass\ benefit\ for\ shift\ workers|spikeball\ pass\ benefit\ for\ night\ staff|spikeball\ pass\ benefit\ for\ weekend\ staff|spikeball\ pass\ benefit\ for\ hourly\ staff|spikeball\ pass\ benefit\ for\ managers|spikeball\ pass\ benefit\ for\ directors|spikeball\ pass\ benefit\ for\ drivers|spikeball\ pass\ benefit\ for\ nurses|spikeball\ pass\ benefit\ for\ trainees|spikeball\ pass\ benefit\ for\ part\-time\ workers|spikeball\ pass\ benefits\ for\ part\-time\ workers|spikeball\ pass\ benefit\ for\ full\-time\ workers|spikeball\ pass\ benefits\ for\ full\-time\ workers|spikeball\ pass\ benefit\ for\ our\ contractors|spikeball\ pass\ benefits\ for\ our\ contractors|spikeball\ pass\ benefit\ of\ \$250|spikeball\ pass\ benefit\ of\ \$300|spikeball\ pass\ benefit\ worth\ \$100|spikeball\ pass\ benefit\ worth\ \$500|spikeball\ pass\ benefit\ up\ to\ \$100|spikeball\ pass\ benefits\ up\ to\ \$100|spikeball\ pass\ benefit\ \(monthly\)|spikeball\ pass\ benefits\ \(monthly\)|spikeball\ pass\ benefit\ \(remote\)|spikeball\ pass\ benefit\ \(for\ employees\)|spikeball\ pass\ benefit\ subsidy|spikeball\ pass\ benefit\ discount|spikeball\ pass\ benefit\ voucher|subsidized\ spikeball\ pass\ benefit|subsidized\ spikeball\ pass\ benefits|company\ spikeball\ pass\ benefit|company\ spikeball\ pass\ benefits|spikeball\ pass\ benefit\ –\ program|spikeball\ pass\ benefit\ –\ included|spikeball\ pass\ benefit!!|spikeball\ pass\ benefits!!|spikeball\ pass\ benefit!\?|spikeball\ pass\ benefit\ for\ students|spikeball\ pass\ benefits\ for\ students|spikeball\ pass\ benefit\ for\ learners|spikeball\ pass\ benefits\ for\ learners|spikeball\ pass\ benefit\ for\ pupils|spikeball\ pass\ benefit\ for\ teachers|spikeball\ pass\ benefit\ for\ parents|spikeball\ pass\ benefit\ for\ graduates|spikeball\ pass\ benefit\ for\ alumni|spikeball\ pass\ benefit\ for\ a\ student|student\ spikeball\ pass\ benefit|student\ spikeball\ pass\ benefits|spikeball\ pass\ benefit\ credit|spikeball\ pass\ benefits\ credit|spikeball\ pass\ benefit\ credits|spikeball\ pass\ benefit\ worth\ \$250|spikeball\ pass\ benefits\ worth\ \$250|spikeball\ pass\ benefit\ worth\ \$50|spikeball\ pass\ benefit\ worth\ \$200|spikeball\ pass\ benefit\ worth\ \$75|spikeball\ pass\ benefit\ worth\ \$150|spikeball\ pass\ benefit\ of\ \$500|spikeball\ pass\ benefits\ of\ \$500|spikeball\ pass\ benefit\ up\ to\ \$250|spikeball\ pass\ benefits\ up\ to\ \$250|spikeball\ pass\ benefit\ allowance|spikeball\ pass\ benefits\ allowance|spikeball\ pass\ benefit\ cashback|spikeball\ pass\ benefit\ rebate|spikeball\ pass\ benefit\ refund|spikeball\ pass\ benefit\-programs|spikeball\ pass\ benefits\-programs|spikeball\ pass\ benefit\-plans|spikeball\ pass\ benefit\-packages|spikeball\ pass\ benefit–program|spikeball\ pass\ benefit–programs|spikeball\ pass\ benefit–plan|spikeball\ pass\ benefit–plans|spikeball\ pass\ benefit–package|spikeball\ pass\ benefit–packages|spikeball\ pass\ benefits–program|spikeball\ pass\ benefits–programs|spikeball\ pass\ benefit—program|spikeball\ pass\ benefit—programs|spikeball\ pass\ benefit—plan|spikeball\ pass\ benefit—package|spikeball\ pass\ benefit\ \(staff\)|spikeball\ pass\ benefits\ \(staff\)|spikeball\ pass\ benefit\ \(employees\)|spikeball\ pass\ benefit\ \(team\)|spikeball\ pass\ benefit\ \(all\ staff\)|spikeball\ pass\ benefit\ \(everyone\)|spikeball\ pass\ benefit\ \(for\ staff\)|no\ spikeball\ pass\ benefit|no\ spikeball\ pass\ benefits|spikeball\ pass\ benefit\ policy|spikeball\ pass\ benefits\ policy|spikeball\ pass\ benefit\ policies|spikeball\ pass\ benefits–plan|spikeball\ pass\ benefits–plans|spikeball\ pass\ benefits–package|spikeball\ pass\ benefits–packages|spikeball\ pass\ benefits—program|spikeball\ pass\ benefits—programs|spikeball\ pass\ benefits—plan|spikeball\ pass\ benefits—plans|spikeball\ pass\ benefits—package|spikeball\ pass\ benefits—packages|spikeball\ pass\ benefit—plans|spikeball\ pass\ benefit—packages|spikeball\ pass\ benefit\-perk|spikeball\ pass\ benefit\-perks|spikeball\ pass\ benefits\-perk|spikeball\ pass\ benefit\-scheme|spikeball\ pass\ benefit\-schemes|spikeball\ pass\ benefit\-option|spikeball\ pass\ benefit\-options|spikeball\ pass\ benefit\-policy|spikeball\ pass\ benefit\-policies|spikeball\ pass\ benefit\-entitlement|spikeball\ pass\ benefit\-reimbursement|spikeball\ pass\ benefit\-stipend|spikeball\ pass\ benefit\-allowance|a\ spikeball\ pass\ benefit\ plan|a\ spikeball\ pass\ benefit\ plans|a\ spikeball\ pass\ benefit\ package|a\ spikeball\ pass\ benefit\ packages|a\ spikeball\ pass\ benefits\ plan|a\ spikeball\ pass\ benefits\ package|a\ spikeball\ pass\ benefit\ perk|a\ spikeball\ pass\ benefit\ scheme|a\ spikeball\ pass\ benefit\ policy|the\ spikeball\ pass\ benefit\ plan|the\ spikeball\ pass\ benefit\ package|the\ spikeball\ pass\ benefits\ plan|the\ spikeball\ pass\ benefits\ package|the\ spikeball\ pass\ benefit\ perk|the\ spikeball\ pass\ benefit\ scheme|spikeball\ pass\ benefit\ today|spikeball\ pass\ benefits\ today|spikeball\ pass\ benefit\ now|spikeball\ pass\ benefits\ now|spikeball\ pass\ benefit\ plan\ today|spikeball\ pass\ benefit\ program\ today|spikeball\ pass\ benefit\ of\ \$400|spikeball\ pass\ benefits\ of\ \$400|spikeball\ pass\ benefit\ worth\ \$400|spikeball\ pass\ benefits\ worth\ \$400|spikeball\ pass\ benefit\ up\ to\ \$400|spikeball\ pass\ benefits\ up\ to\ \$400|spikeball\ pass\ benefit\ of\ \$600|spikeball\ pass\ benefits\ of\ \$600|spikeball\ pass\ benefit\ worth\ \$600|spikeball\ pass\ benefits\ worth\ \$600|spikeball\ pass\ benefit\ up\ to\ \$600|spikeball\ pass\ benefits\ up\ to\ \$600|spikeball\ pass\ benefit\ of\ \$800|spikeball\ pass\ benefits\ of\ \$800|spikeball\ pass\ benefit\ worth\ \$800|spikeball\ pass\ benefits\ worth\ \$800|spikeball\ pass\ benefit\ up\ to\ \$800|spikeball\ pass\ benefits\ up\ to\ \$800|spikeball\ pass\ benefit\ for\ dads|spikeball\ pass\ benefits\ for\ dads|spikeball\ pass\ benefit\ for\ fathers|spikeball\ pass\ benefits\ for\ fathers|spikeball\ pass\ benefits\ for\ parents|spikeball\ pass\ benefit\ for\ crew|spikeball\ pass\ benefits\ for\ crew|spikeball\ pass\ benefit\ for\ aides|spikeball\ pass\ benefits\ for\ aides|spikeball\ pass\ benefit\ for\ temps|spikeball\ pass\ benefits\ for\ temps|spikeball\ pass\ benefit\ for\ helpers|spikeball\ pass\ benefits\ for\ helpers|spikeball\ pass\ benefit\ for\ apprentices|spikeball\ pass\ benefits\ for\ apprentices|spikeball\ pass\ benefit\ for\ applicants|spikeball\ pass\ benefits\ for\ applicants|spikeball\ pass\ benefit\ for\ candidates|spikeball\ pass\ benefits\ for\ candidates|spikeball\ pass\ benefit\ for\ executives|spikeball\ pass\ benefits\ for\ executives|spikeball\ pass\ benefit\ bonus|spikeball\ pass\ benefits\ bonus|spikeball\ pass\ benefit\ grant|spikeball\ pass\ benefits\ grant|spikeball\ pass\ benefit\ points|spikeball\ pass\ benefits\ points|spikeball\ pass\ benefit\ reward|spikeball\ pass\ benefits\ reward|spikeball\ pass\ benefit\ coverage|spikeball\ pass\ benefits\ coverage|spikeball\ pass\ benefit\ fund|spikeball\ pass\ benefits\ fund|spikeball\ pass\ benefit\ support|spikeball\ pass\ benefits\ support|additional\ spikeball\ pass\ benefit|additional\ spikeball\ pass\ benefits|extra\ spikeball\ pass\ benefit|extra\ spikeball\ pass\ benefits|spikeball\ pass\ benefit\ \$400|spikeball\ pass\ benefits\ \$400|spikeball\ pass\ benefit\ \$600|spikeball\ pass\ benefits\ \$600|spikeball\ pass\ benefit\ \$800|spikeball\ pass\ benefits\ \$800|spikeball\ pass\ benefit\ \$900|spikeball\ pass\ benefits\ \$900|spikeball\ pass\ benefit\ of\ \$900|spikeball\ pass\ benefits\ of\ \$900|spikeball\ pass\ benefit\ worth\ \$900|spikeball\ pass\ benefits\ worth\ \$900|spikeball\ pass\ benefit\ up\ to\ \$900|spikeball\ pass\ benefits\ up\ to\ \$900|spikeball\ pass\ benefit\ for\ moms|spikeball\ pass\ benefits\ for\ moms|spikeball\ pass\ benefit\ for\ mothers|spikeball\ pass\ benefits\ for\ mothers|spikeball\ pass\ benefit\ for\ kids|spikeball\ pass\ benefits\ for\ kids|spikeball\ pass\ benefit\ for\ children|spikeball\ pass\ benefits\ for\ children|spikeball\ pass\ benefit\ for\ seniors|spikeball\ pass\ benefits\ for\ seniors|spikeball\ pass\ benefit\ for\ retirees|spikeball\ pass\ benefits\ for\ retirees|spikeball\ pass\ benefit\ for\ veterans|spikeball\ pass\ benefits\ for\ veterans|spikeball\ pass\ benefit\ for\ spouses|spikeball\ pass\ benefits\ for\ spouses|spikeball\ pass\ benefit\ for\ partners|spikeball\ pass\ benefits\ for\ partners|spikeball\ pass\ benefit\ for\ families|spikeball\ pass\ benefits\ for\ families|spikeball\ pass\ benefit\ for\ dependents|spikeball\ pass\ benefits\ for\ dependents|spikeball\ pass\ benefit\ card|spikeball\ pass\ benefits\ card|spikeball\ pass\ benefit\ pass|spikeball\ pass\ benefits\ pass|spikeball\ pass\ benefit\ access|spikeball\ pass\ benefits\ access|spikeball\ pass\ benefit\ entry|spikeball\ pass\ benefits\ entry|spikeball\ pass\ benefit\ \$1000|spikeball\ pass\ benefits\ \$1000|spikeball\ pass\ benefit\ worth\ \$1000|spikeball\ pass\ benefits\ worth\ \$1000|spikeball\ pass\ benefit\ up\ to\ \$1000|spikeball\ pass\ benefits\ up\ to\ \$1000|spikeball\ pass\ benefit\ \$125|spikeball\ pass\ benefits\ \$125|spikeball\ pass\ benefit\ \$175|spikeball\ pass\ benefits\ \$175|spikeball\ pass\ benefit\ for\ grandparents|spikeball\ pass\ benefits\ for\ grandparents|spikeball\ pass\ benefit\ for\ toddlers|spikeball\ pass\ benefits\ for\ toddlers|spikeball\ pass\ benefit\ for\ infants|spikeball\ pass\ benefits\ for\ infants|spikeball\ pass\ benefit\ for\ babies|spikeball\ pass\ benefits\ for\ babies|spikeball\ pass\ benefit\ for\ teens|spikeball\ pass\ benefits\ for\ teens|spikeball\ pass\ benefit\ for\ teenagers|spikeball\ pass\ benefits\ for\ teenagers|spikeball\ pass\ benefit\ for\ adults|spikeball\ pass\ benefits\ for\ adults|spikeball\ pass\ benefit\ for\ women|spikeball\ pass\ benefits\ for\ women|spikeball\ pass\ benefit\ for\ men|spikeball\ pass\ benefits\ for\ men|spikeball\ pass\ benefit\ for\ girls|spikeball\ pass\ benefits\ for\ girls|spikeball\ pass\ benefit\ for\ boys|spikeball\ pass\ benefits\ for\ boys|spikeball\ pass\ benefit\ ticket|spikeball\ pass\ benefits\ ticket|spikeball\ pass\ benefits\ voucher|spikeball\ pass\ benefit\ membership|spikeball\ pass\ benefits\ membership|spikeball\ pass\ benefit\ subscription|spikeball\ pass\ benefits\ subscription|spikeball\ pass\ benefit\ \$1500|spikeball\ pass\ benefits\ \$1500|spikeball\ pass\ benefit\ worth\ \$1500|spikeball\ pass\ benefits\ worth\ \$1500|spikeball\ pass\ benefit\ up\ to\ \$1500|spikeball\ pass\ benefits\ up\ to\ \$1500|spikeball\ pass\ benefit\ \$225|spikeball\ pass\ benefits\ \$225|spikeball\ pass\ benefit\ \$275|spikeball\ pass\ benefits\ \$275|spikeball\ pass\ benefit\ is\ included|spikeball\ pass\ benefits\ are\ included|spikeball\ pass\ benefit\ is\ provided|spikeball\ pass\ benefits\ are\ provided|spikeball\ pass\ benefit\ \-\ included|spikeball\ pass\ benefits\ \-\ included|spikeball\ pass\ benefit\ \-\ provided|spikeball\ pass\ benefits\ \-\ provided|a\ monthly\ spikeball\ pass\ benefit|a\ monthly\ spikeball\ pass\ benefits|the\ monthly\ spikeball\ pass\ benefit|spikeball\ pass\ benefit\ per\ month|spikeball\ pass\ benefits\ per\ month|spikeball\ pass\ benefit\ per\ year|spikeball\ pass\ benefits\ per\ year|spikeball\ pass\ benefit\ \(worth\ \$100\)|spikeball\ pass\ benefits\ \(worth\ \$100\)|spikeball\ pass\ benefit\ \&\ more|spikeball\ pass\ benefits\ \&\ more|spikeball\ pass\ benefit\ from\ day\ one|spikeball\ pass\ benefits\ from\ day\ one|spikeball\ pass\ benefit\ for\ every\ employee|spikeball\ pass\ benefits\ for\ every\ employee|spikeball\ pass\ benefit\ for\ each\ employee|spikeball\ pass\ benefits\ for\ each\ employee|spikeball\ pass\ benefit\ for\ every\ worker|spikeball\ pass\ benefits\ for\ every\ worker|spikeball\ pass\ benefit\ for\ each\ worker|spikeball\ pass\ benefits\ for\ each\ worker|spikeball\ pass\ benefit\ for\ employee|spikeball\ pass\ benefits\ for\ employee|spikeball\ pass\ benefit\ for\ worker|spikeball\ pass\ benefits\ for\ worker|spikeball\ pass\ benefit\ for\ all\ the\ staff|spikeball\ pass\ benefits\ for\ all\ the\ staff|spikeball\ pass\ benefit\ for\ all\ the\ employees|spikeball\ pass\ benefits\ for\ all\ the\ employees|spikeball\ pass\ benefit\ perks|spikeball\ pass\ benefits\ perks|spikeball\ pass\ benefit\ weekly|spikeball\ pass\ benefits\ weekly|spikeball\ pass\ benefit\ \$700|spikeball\ pass\ benefits\ \$700|spikeball\ pass\ benefit\ \$500|spikeball\ pass\ benefits\ \$500|spikeball\ pass\ benefit\ worth\ \$950|spikeball\ pass\ benefits\ worth\ \$950|spikeball\ pass\ benefit\ worth\ \$700|spikeball\ pass\ benefits\ worth\ \$700|spikeball\ pass\ benefit\ up\ to\ \$700|spikeball\ pass\ benefits\ up\ to\ \$700|spikeball\ pass\ benefit\ for\ sons|spikeball\ pass\ benefits\ for\ sons|spikeball\ pass\ benefit\ for\ daughters|spikeball\ pass\ benefits\ for\ daughters|spikeball\ pass\ benefit\ for\ siblings|spikeball\ pass\ benefits\ for\ siblings|spikeball\ pass\ benefit\ for\ brothers|spikeball\ pass\ benefits\ for\ brothers|spikeball\ pass\ benefit\ for\ sisters|spikeball\ pass\ benefits\ for\ sisters|spikeball\ pass\ benefit\ for\ husbands|spikeball\ pass\ benefits\ for\ husbands|spikeball\ pass\ benefit\ for\ wives|spikeball\ pass\ benefits\ for\ wives|spikeball\ pass\ benefit\ for\ grandchildren|spikeball\ pass\ benefits\ for\ grandchildren|spikeball\ pass\ benefit\ for\ nieces|spikeball\ pass\ benefits\ for\ nieces|spikeball\ pass\ benefit\ for\ nephews|spikeball\ pass\ benefits\ for\ nephews|spikeball\ pass\ benefit\ for\ uncles|spikeball\ pass\ benefits\ for\ uncles|spikeball\ pass\ benefit\ for\ aunts|spikeball\ pass\ benefits\ for\ aunts|spikeball\ pass\ benefit\ for\ cousins|spikeball\ pass\ benefits\ for\ cousins|spikeball\ pass\ benefit\ wallet|spikeball\ pass\ benefits\ wallet|spikeball\ pass\ benefit\ gift|spikeball\ pass\ benefits\ gift|spikeball\ pass\ benefit\ coupon|spikeball\ pass\ benefits\ coupon|spikeball\ pass\ benefit\ deal|spikeball\ pass\ benefits\ deal|spikeball\ pass\ benefit\ credit\ card|spikeball\ pass\ benefits\ credit\ card|spikeball\ pass\ benefit\ gift\ card|spikeball\ pass\ benefits\ gift\ card|spikeball\ pass\ benefit\ \$2000|spikeball\ pass\ benefits\ \$2000|spikeball\ pass\ benefit\ worth\ \$2000|spikeball\ pass\ benefits\ worth\ \$2000|spikeball\ pass\ benefit\ up\ to\ \$2000|spikeball\ pass\ benefits\ up\ to\ \$2000|spikeball\ pass\ benefit\ \$325|spikeball\ pass\ benefits\ \$325|spikeball\ pass\ benefit\ \$375|spikeball\ pass\ benefits\ \$375|spikeball\ pass\ benefit…|spikeball\ pass\ benefits…|spikeball\ pass\ benefit\ …|spikeball\ pass\ benefits\ …|spikeball\ pass\ benefit\-|spikeball\ pass\ benefits\-|spikeball\ pass\ benefit\ \-|spikeball\ pass\ benefits\ \-|spikeball\ pass\ benefit–|spikeball\ pass\ benefits–|spikeball\ pass\ benefit—|spikeball\ pass\ benefits—|spikeball\ pass\ benefit\ wallet\ for\ employees|spikeball\ pass\ benefits\ wallet\ for\ employees|spikeball\ pass\ benefit\ wallet\ for\ staff|spikeball\ pass\ benefits\ wallet\ for\ staff|spikeball\ pass\ benefit\ for\ in\-laws|spikeball\ pass\ benefits\ for\ in\-laws|spikeball\ pass\ benefit\ for\ stepchildren|spikeball\ pass\ benefits\ for\ stepchildren|spikeball\ pass\ benefit\ for\ stepkids|spikeball\ pass\ benefits\ for\ stepkids|spikeball\ pass\ benefit\ for\ foster\ children|spikeball\ pass\ benefits\ for\ foster\ children|spikeball\ pass\ benefit\ for\ adopted\ children|spikeball\ pass\ benefits\ for\ adopted\ children|spikeball\ pass\ benefit\ for\ godchildren|spikeball\ pass\ benefits\ for\ godchildren|spikeball\ pass\ benefit\ for\ grandsons|spikeball\ pass\ benefits\ for\ grandsons|spikeball\ pass\ benefit\ for\ granddaughters|spikeball\ pass\ benefits\ for\ granddaughters|spikeball\ pass\ benefit\ for\ great\-grandchildren|spikeball\ pass\ benefits\ for\ great\-grandchildren|spikeball\ pass\ benefit\ for\ parents\-in\-law|spikeball\ pass\ benefits\ for\ parents\-in\-law|spikeball\ pass\ benefit\ for\ mothers\-in\-law|spikeball\ pass\ benefits\ for\ mothers\-in\-law|spikeball\ pass\ benefit\ for\ fathers\-in\-law|spikeball\ pass\ benefits\ for\ fathers\-in\-law|spikeball\ pass\ benefit\ for\ sisters\-in\-law|spikeball\ pass\ benefits\ for\ sisters\-in\-law|spikeball\ pass\ benefit\ for\ brothers\-in\-law|spikeball\ pass\ benefits\ for\ brothers\-in\-law|spikeball\ pass\ benefit\ check|spikeball\ pass\ benefits\ check|spikeball\ pass\ benefit\ payout|spikeball\ pass\ benefits\ payout|spikeball\ pass\ benefit\ app|spikeball\ pass\ benefits\ app|spikeball\ pass\ benefit\ portal|spikeball\ pass\ benefits\ portal|spikeball\ pass\ benefit\ account|spikeball\ pass\ benefits\ account|spikeball\ pass\ benefit\ balance|spikeball\ pass\ benefits\ balance|spikeball\ pass\ benefit\ \$2500|spikeball\ pass\ benefits\ \$2500|spikeball\ pass\ benefit\ worth\ \$2500|spikeball\ pass\ benefits\ worth\ \$2500|spikeball\ pass\ benefit\ up\ to\ \$2500|spikeball\ pass\ benefits\ up\ to\ \$2500|spikeball\ pass\ benefit\ \$100|spikeball\ pass\ benefits\ \$100|spikeball\ pass\ benefit\ \$425|spikeball\ pass\ benefits\ \$425|spikeball\ pass\ benefit\ \$475|spikeball\ pass\ benefits\ \$475|spikeball\ pass\ benefit\ each\ month|spikeball\ pass\ benefits\ each\ month|spikeball\ pass\ benefit\ every\ month|spikeball\ pass\ benefits\ every\ month|spikeball\ pass\ benefit\ each\ year|spikeball\ pass\ benefits\ each\ year|spikeball\ pass\ benefit\ every\ year|spikeball\ pass\ benefits\ every\ year|spikeball\ pass\ benefit\ each\ week|spikeball\ pass\ benefits\ each\ week|spikeball\ pass\ benefit\ every\ week|spikeball\ pass\ benefits\ every\ week|spikeball\ pass\ benefit\ each\ day|spikeball\ pass\ benefits\ each\ day|spikeball\ pass\ benefit\ every\ day|spikeball\ pass\ benefits\ every\ day|spikeball\ pass\ benefit\ per\ week|spikeball\ pass\ benefits\ per\ week|spikeball\ pass\ benefit\ per\ day|spikeball\ pass\ benefits\ per\ day|spikeball\ pass\ benefit;|spikeball\ pass\ benefits;|spikeball\ pass\ benefit,|spikeball\ pass\ benefits,|spikeball\ pass\ benefit\ check\ for\ employees|spikeball\ pass\ benefits\ check\ for\ employees|spikeball\ pass\ benefit\ account\ for\ staff|spikeball\ pass\ benefits\ account\ for\ staff|free\ spikeball\ pass\ benefits\ for\ all\ staff|free\ spikeball\ pass\ benefit\ for\ all\ employees|free\ spikeball\ pass\ benefits\ for\ all\ employees|free\ spikeball\ pass\ benefits\ for\ team|free\ spikeball\ pass\ benefit\ for\ volunteers|free\ spikeball\ pass\ benefits\ for\ volunteers|free\ spikeball\ pass\ benefit\ for\ workers|free\ spikeball\ pass\ benefits\ for\ workers|free\ spikeball\ pass\ benefit\ for\ everyone|free\ spikeball\ pass\ benefits\ for\ everyone|free\ spikeball\ pass\ benefit\ for\ team\ members|free\ spikeball\ pass\ benefits\ for\ team\ members|free\ spikeball\ pass\ benefit\ for\ colleagues|free\ spikeball\ pass\ benefits\ for\ colleagues|includes\ spikeball\ pass\ benefit\ for\ staff|includes\ spikeball\ pass\ benefits\ for\ staff|includes\ spikeball\ pass\ benefit\ for\ employees|includes\ spikeball\ pass\ benefits\ for\ employees|includes\ spikeball\ pass\ benefit\ for\ all\ staff|includes\ spikeball\ pass\ benefits\ for\ all\ staff|includes\ spikeball\ pass\ benefit\ for\ all\ employees|includes\ spikeball\ pass\ benefits\ for\ all\ employees|includes\ spikeball\ pass\ benefit\ for\ team|includes\ spikeball\ pass\ benefits\ for\ team|includes\ spikeball\ pass\ benefit\ for\ volunteers|includes\ spikeball\ pass\ benefits\ for\ volunteers|includes\ spikeball\ pass\ benefit\ for\ workers|includes\ spikeball\ pass\ benefits\ for\ workers|includes\ spikeball\ pass\ benefit\ for\ everyone|includes\ spikeball\ pass\ benefits\ for\ everyone|includes\ spikeball\ pass\ benefit\ for\ team\ members|includes\ spikeball\ pass\ benefits\ for\ team\ members|includes\ spikeball\ pass\ benefit\ for\ colleagues|includes\ spikeball\ pass\ benefits\ for\ colleagues|with\ spikeball\ pass\ benefit\ for\ staff|with\ spikeball\ pass\ benefits\ for\ staff|with\ spikeball\ pass\ benefit\ for\ employees|with\ spikeball\ pass\ benefits\ for\ employees|with\ spikeball\ pass\ benefit\ for\ all\ staff|with\ spikeball\ pass\ benefits\ for\ all\ staff|with\ spikeball\ pass\ benefit\ for\ all\ employees|with\ spikeball\ pass\ benefits\ for\ all\ employees|with\ spikeball\ pass\ benefit\ for\ team|with\ spikeball\ pass\ benefits\ for\ team|with\ spikeball\ pass\ benefit\ for\ volunteers|with\ spikeball\ pass\ benefits\ for\ volunteers|with\ spikeball\ pass\ benefit\ for\ workers|with\ spikeball\ pass\ benefits\ for\ workers|with\ spikeball\ pass\ benefit\ for\ everyone|with\ spikeball\ pass\ benefits\ for\ everyone|with\ spikeball\ pass\ benefit\ for\ team\ members|with\ spikeball\ pass\ benefits\ for\ team\ members|with\ spikeball\ pass\ benefit\ for\ colleagues|with\ spikeball\ pass\ benefits\ for\ colleagues|our\ spikeball\ pass\ benefits\ for\ employees|our\ spikeball\ pass\ benefit\ for\ all\ staff|our\ spikeball\ pass\ benefits\ for\ all\ staff|our\ spikeball\ pass\ benefit\ for\ all\ employees|our\ spikeball\ pass\ benefits\ for\ all\ employees|our\ spikeball\ pass\ benefits\ for\ team|our\ spikeball\ pass\ benefit\ for\ volunteers|our\ spikeball\ pass\ benefits\ for\ volunteers|our\ spikeball\ pass\ benefit\ for\ workers|our\ spikeball\ pass\ benefits\ for\ workers|our\ spikeball\ pass\ benefit\ for\ everyone|our\ spikeball\ pass\ benefits\ for\ everyone|our\ spikeball\ pass\ benefit\ for\ team\ members|our\ spikeball\ pass\ benefits\ for\ team\ members|our\ spikeball\ pass\ benefit\ for\ colleagues|our\ spikeball\ pass\ benefits\ for\ colleagues|your\ spikeball\ pass\ benefits\ for\ staff|your\ spikeball\ pass\ benefit\ for\ employees|your\ spikeball\ pass\ benefits\ for\ employees|your\ spikeball\ pass\ benefit\ for\ all\ staff|your\ spikeball\ pass\ benefits\ for\ all\ staff|your\ spikeball\ pass\ benefit\ for\ all\ employees|your\ spikeball\ pass\ benefits\ for\ all\ employees|your\ spikeball\ pass\ benefit\ for\ team|your\ spikeball\ pass\ benefits\ for\ team|your\ spikeball\ pass\ benefit\ for\ volunteers|your\ spikeball\ pass\ benefits\ for\ volunteers|your\ spikeball\ pass\ benefit\ for\ workers|your\ spikeball\ pass\ benefits\ for\ workers|your\ spikeball\ pass\ benefit\ for\ everyone|your\ spikeball\ pass\ benefits\ for\ everyone|your\ spikeball\ pass\ benefit\ for\ team\ members|your\ spikeball\ pass\ benefits\ for\ team\ members|your\ spikeball\ pass\ benefit\ for\ colleagues|your\ spikeball\ pass\ benefits\ for\ colleagues|spikeball\ pass\ benefit\ for\ widows|spikeball\ pass\ benefits\ for\ widows|spikeball\ pass\ benefit\ for\ widowers|spikeball\ pass\ benefits\ for\ widowers|spikeball\ pass\ benefit\ for\ orphans|spikeball\ pass\ benefits\ for\ orphans|spikeball\ pass\ benefit\ for\ foster\ parents|spikeball\ pass\ benefits\ for\ foster\ parents|spikeball\ pass\ benefit\ for\ single\ parents|spikeball\ pass\ benefits\ for\ single\ parents|spikeball\ pass\ benefit\ for\ new\ parents|spikeball\ pass\ benefits\ for\ new\ parents|spikeball\ pass\ benefit\ for\ expecting\ mothers|spikeball\ pass\ benefits\ for\ expecting\ mothers|spikeball\ pass\ benefit\ for\ pregnant\ women|spikeball\ pass\ benefits\ for\ pregnant\ women|spikeball\ pass\ benefit\ helpline|spikeball\ pass\ benefits\ helpline|spikeball\ pass\ benefit\ hotline|spikeball\ pass\ benefits\ hotline|spikeball\ pass\ benefit\ center|spikeball\ pass\ benefits\ center|spikeball\ pass\ benefit\ centre|spikeball\ pass\ benefits\ centre|spikeball\ pass\ benefit\ office|spikeball\ pass\ benefits\ office|spikeball\ pass\ benefit\ desk|spikeball\ pass\ benefits\ desk|spikeball\ pass\ benefit\ line|spikeball\ pass\ benefits\ line|spikeball\ pass\ benefit\ \$3000|spikeball\ pass\ benefits\ \$3000|spikeball\ pass\ benefit\ worth\ \$3000|spikeball\ pass\ benefits\ worth\ \$3000|spikeball\ pass\ benefit\ up\ to\ \$3000|spikeball\ pass\ benefits\ up\ to\ \$3000|spikeball\ pass\ benefit\ \$525|spikeball\ pass\ benefits\ \$525|spikeball\ pass\ benefit\ \$575|spikeball\ pass\ benefits\ \$575|spikeball\ pass\ benefit\ twice\ a\ month|spikeball\ pass\ benefits\ twice\ a\ month|spikeball\ pass\ benefit\ twice\ a\ year|spikeball\ pass\ benefits\ twice\ a\ year|spikeball\ pass\ benefit\ once\ a\ month|spikeball\ pass\ benefits\ once\ a\ month|spikeball\ pass\ benefit\ once\ a\ year|spikeball\ pass\ benefits\ once\ a\ year|spikeball\ pass\ benefit\.\.|spikeball\ pass\ benefits\.\.|free\ spikeball\-pass\ benefit|free\ spikeball\-pass\ benefits|includes\ spikeball\-pass\ benefit|includes\ spikeball\-pass\ benefits|with\ spikeball\-pass\ benefit|with\ spikeball\-pass\ benefits|our\ spikeball\-pass\ benefit|our\ spikeball\-pass\ benefits|your\ spikeball\-pass\ benefit|your\ spikeball\-pass\ benefits|a\ spikeball\-pass\ benefits|the\ spikeball\-pass\ benefit|monthly\ spikeball\-pass\ benefit|monthly\ spikeball\-pass\ benefits|annual\ spikeball\-pass\ benefit|annual\ spikeball\-pass\ benefits|generous\ spikeball\-pass\ benefit|generous\ spikeball\-pass\ benefits|paid\ spikeball\-pass\ benefit|paid\ spikeball\-pass\ benefits|spikeball\-pass\ benefits\ for\ employees|spikeball\-pass\ benefits\ for\ all\ staff|spikeball\-pass\ benefits\ for\ all\ employees|spikeball\-pass\ benefits\ for\ team|spikeball\-pass\ benefit\ for\ volunteers|spikeball\-pass\ benefits\ for\ volunteers|spikeball\-pass\ benefit\ for\ workers|spikeball\-pass\ benefits\ for\ workers|spikeball\-pass\ benefit\ for\ everyone|spikeball\-pass\ benefits\ for\ everyone|spikeball\-pass\ benefit\ for\ team\ members|spikeball\-pass\ benefits\ for\ team\ members|spikeball\-pass\ benefit\ for\ colleagues|spikeball\-pass\ benefits\ for\ colleagues|spikeball\-pass\ benefit\ for\ contractors|spikeball\-pass\ benefits\ for\ contractors|spikeball\-pass\ benefit\ for\ interns|spikeball\-pass\ benefits\ for\ interns|spikeball\-pass\ benefit\ package|spikeball\-pass\ benefits\ package|spikeball\-pass\ benefit\ scheme|spikeball\-pass\ benefits\ scheme|spikeball\-pass\ benefit\ policy|spikeball\-pass\ benefits\ policy|spikeball\-pass\ benefit\ perk|spikeball\-pass\ benefits\ perk|spikeball\-pass\ benefit\ options|spikeball\-pass\ benefits\ options|spikeball\ pass\ benefit\ \$3500|spikeball\ pass\ benefits\ \$3500|spikeball\ pass\ benefit\ worth\ \$3500|spikeball\ pass\ benefits\ worth\ \$3500|spikeball\ pass\ benefit\ up\ to\ \$3500|spikeball\ pass\ benefits\ up\ to\ \$3500|spikeball\ pass\ benefit\ \$625|spikeball\ pass\ benefits\ \$625|spikeball\ pass\ benefit\ \$675|spikeball\ pass\ benefits\ \$675|spikeball\ pass\ benefit\ for\ stepparents|spikeball\ pass\ benefits\ for\ stepparents|spikeball\ pass\ benefit\ for\ stepmothers|spikeball\ pass\ benefits\ for\ stepmothers|spikeball\ pass\ benefit\ for\ stepfathers|spikeball\ pass\ benefits\ for\ stepfathers|spikeball\ pass\ benefit\ for\ godparents|spikeball\ pass\ benefits\ for\ godparents|spikeball\ pass\ benefit\ for\ godmothers|spikeball\ pass\ benefits\ for\ godmothers|spikeball\ pass\ benefit\ for\ godfathers|spikeball\ pass\ benefits\ for\ godfathers|spikeball\ pass\ benefit\ for\ boyfriends|spikeball\ pass\ benefits\ for\ boyfriends|spikeball\ pass\ benefit\ for\ girlfriends|spikeball\ pass\ benefits\ for\ girlfriends|spikeball\ pass\ benefit\ marketplace|spikeball\ pass\ benefits\ marketplace|spikeball\ pass\ benefit\ store|spikeball\ pass\ benefits\ store|spikeball\ pass\ benefit\ shop|spikeball\ pass\ benefits\ shop|spikeball\ pass\ benefit\ catalog|spikeball\ pass\ benefits\ catalog|spikeball\ pass\ benefit\ catalogue|spikeball\ pass\ benefits\ catalogue|spikeball\ pass\ benefit\ directory|spikeball\ pass\ benefits\ directory|spikeball\ pass\ benefit\ guide|spikeball\ pass\ benefits\ guide|spikeball\ pass\ benefit\ handbook|spikeball\ pass\ benefits\ handbook|spikeball\ pass\ benefit\ every\ other\ month|spikeball\ pass\ benefits\ every\ other\ month|spikeball\ pass\ benefit\ every\ other\ year|spikeball\ pass\ benefits\ every\ other\ year|spikeball\ pass\ benefit\ every\ other\ week|spikeball\ pass\ benefits\ every\ other\ week|spikeball\ pass\ benefit\ twice\ weekly|spikeball\ pass\ benefits\ twice\ weekly|spikeball\ pass\ benefit\ twice\ monthly|spikeball\ pass\ benefits\ twice\ monthly|spikeball\ pass\ benefit\ twice\ yearly|spikeball\ pass\ benefits\ twice\ yearly|spikeball\ pass\ benefit\ once\ weekly|spikeball\ pass\ benefits\ once\ weekly|spikeball\ pass\ benefits\.\.\.|"spikeball\ pass\ benefit"|"spikeball\ pass\ benefits"|'spikeball\ pass\ benefit'|'spikeball\ pass\ benefits'|“spikeball\ pass\ benefit”|“spikeball\ pass\ benefits”|‘spikeball\ pass\ benefit’|‘spikeball\ pass\ benefits’|\[spikeball\ pass\ benefit\]|\[spikeball\ pass\ benefits\]|\{spikeball\ pass\ benefit\}|\{spikeball\ pass\ benefits\}|«spikeball\ pass\ benefit»|«spikeball\ pass\ benefits»|\(spikeball\ pass\ benefit|\(spikeball\ pass\ benefits|\[spikeball\ pass\ benefit|\[spikeball\ pass\ benefits|spikeball​\ pass\ benefit|spikeball​\ pass\ benefits|spikeball\ pass\ bene​fit|spikeball\ pass\ bene​fits|spikeball‌\ pass\ benefit|spikeball‌\ pass\ benefits|spikeball\ pass\ bene‌fit|spikeball\ pass\ bene‌fits|spikeball‍\ pass\ benefit|spikeball‍\ pass\ benefits|spikeball\ pass\ bene‍fit|spikeball\ pass\ bene‍fits|spikeball­\ pass\ benefit|spikeball­\ pass\ benefits|spikeball\ pass\ bene­fit|spikeball\ pass\ bene­fits|spikeball⁠\ pass\ benefit|spikeball⁠\ pass\ benefits|spikeball\ pass\ bene⁠fit|spikeball\ pass\ bene⁠fits|spikeball﻿\ pass\ benefit|spikeball﻿\ pass\ benefits|spikeball\ pass\ bene﻿fit|spikeball\ pass\ bene﻿fits|spikeball\ pass\ benefit\ \&\ perks|spikeball\ pass\ benefits\ \&\ perks|spikeball\ pass\ benefit\ \+\ perks|spikeball\ pass\ benefits\ \+\ perks|spikeball\ pass\ benefit\ \&\ benefits|spikeball\ pass\ benefits\ \&\ benefits|spikeball\ pass\ benefit\ \+\ benefits|spikeball\ pass\ benefits\ \+\ benefits|spikeball\ pass\ benefit\ \&\ extras|spikeball\ pass\ benefits\ \&\ extras|spikeball\ pass\ benefit\ \+\ extras|spikeball\ pass\ benefits\ \+\ extras|plus\ spikeball\ pass\ benefit|plus\ spikeball\ pass\ benefits|plus\ spikeball\ pass\ benefit\ program|plus\ spikeball\ pass\ benefits\ program|also\ spikeball\ pass\ benefit|also\ spikeball\ pass\ benefits|also\ spikeball\ pass\ benefit\ program|also\ spikeball\ pass\ benefits\ program|our\ spikeball\ pass\ benefit\ scheme|our\ spikeball\ pass\ benefits\ scheme|our\ spikeball\ pass\ benefit\ perk|our\ spikeball\ pass\ benefits\ perk|your\ spikeball\ pass\ benefits\ program|your\ spikeball\ pass\ benefits\ plan|your\ spikeball\ pass\ benefit\ package|your\ spikeball\ pass\ benefits\ package|your\ spikeball\ pass\ benefit\ scheme|your\ spikeball\ pass\ benefits\ scheme|your\ spikeball\ pass\ benefit\ perk|your\ spikeball\ pass\ benefits\ perk|the\ spikeball\ pass\ benefits\ program|the\ spikeball\ pass\ benefits\ scheme|the\ spikeball\ pass\ benefits\ perk|a\ spikeball\ pass\ benefits\ scheme|a\ spikeball\ pass\ benefits\ perk|free\ spikeball\ pass\ benefit\ package|free\ spikeball\ pass\ benefits\ package|free\ spikeball\ pass\ benefit\ scheme|free\ spikeball\ pass\ benefits\ scheme|free\ spikeball\ pass\ benefit\ perk|free\ spikeball\ pass\ benefits\ perk|staff\ spikeball\ pass\ benefits\ program|staff\ spikeball\ pass\ benefit\ plan|staff\ spikeball\ pass\ benefits\ plan|staff\ spikeball\ pass\ benefit\ package|staff\ spikeball\ pass\ benefits\ package|staff\ spikeball\ pass\ benefit\ scheme|staff\ spikeball\ pass\ benefits\ scheme|staff\ spikeball\ pass\ benefit\ perk|staff\ spikeball\ pass\ benefits\ perk|employee\ spikeball\ pass\ benefits\ plan|employee\ spikeball\ pass\ benefit\ package|employee\ spikeball\ pass\ benefits\ package|employee\ spikeball\ pass\ benefit\ scheme|employee\ spikeball\ pass\ benefits\ scheme|employee\ spikeball\ pass\ benefit\ perk|employee\ spikeball\ pass\ benefits\ perk|monthly\ spikeball\ pass\ benefit\ scheme|monthly\ spikeball\ pass\ benefits\ scheme|monthly\ spikeball\ pass\ benefit\ perk|monthly\ spikeball\ pass\ benefits\ perk|annual\ spikeball\ pass\ benefits\ program|annual\ spikeball\ pass\ benefits\ plan|annual\ spikeball\ pass\ benefits\ package|annual\ spikeball\ pass\ benefit\ scheme|annual\ spikeball\ pass\ benefits\ scheme|annual\ spikeball\ pass\ benefit\ perk|annual\ spikeball\ pass\ benefits\ perk|generous\ spikeball\ pass\ benefits\ plan|generous\ spikeball\ pass\ benefits\ package|generous\ spikeball\ pass\ benefit\ scheme|generous\ spikeball\ pass\ benefits\ scheme|generous\ spikeball\ pass\ benefit\ perk|generous\ spikeball\ pass\ benefits\ perk|paid\ spikeball\ pass\ benefit\ program|paid\ spikeball\ pass\ benefits\ program|paid\ spikeball\ pass\ benefit\ plan|paid\ spikeball\ pass\ benefits\ plan|paid\ spikeball\ pass\ benefit\ package|paid\ spikeball\ pass\ benefits\ package|paid\ spikeball\ pass\ benefit\ scheme|paid\ spikeball\ pass\ benefits\ scheme|paid\ spikeball\ pass\ benefit\ perk|paid\ spikeball\ pass\ benefits\ perk|includes\ spikeball\ pass\ benefits\ program|includes\ spikeball\ pass\ benefit\ plan|includes\ spikeball\ pass\ benefits\ plan|includes\ spikeball\ pass\ benefit\ package|includes\ spikeball\ pass\ benefits\ package|includes\ spikeball\ pass\ benefit\ scheme|includes\ spikeball\ pass\ benefits\ scheme|includes\ spikeball\ pass\ benefit\ perk|includes\ spikeball\ pass\ benefits\ perk|with\ spikeball\ pass\ benefit\ program|with\ spikeball\ pass\ benefits\ program|with\ spikeball\ pass\ benefit\ plan|with\ spikeball\ pass\ benefits\ plan|with\ spikeball\ pass\ benefit\ package|with\ spikeball\ pass\ benefits\ package|with\ spikeball\ pass\ benefit\ scheme|with\ spikeball\ pass\ benefits\ scheme|with\ spikeball\ pass\ benefit\ perk|with\ spikeball\ pass\ benefits\ perk|spikeball\ pass\ benefit\ for\ fiances|spikeball\ pass\ benefits\ for\ fiances|spikeball\ pass\ benefit\ for\ fiancees|spikeball\ pass\ benefits\ for\ fiancees|spikeball\ pass\ benefit\ for\ roommates|spikeball\ pass\ benefits\ for\ roommates|spikeball\ pass\ benefit\ for\ housemates|spikeball\ pass\ benefits\ for\ housemates|spikeball\ pass\ benefit\ for\ neighbors|spikeball\ pass\ benefits\ for\ neighbors|spikeball\ pass\ benefit\ for\ neighbours|spikeball\ pass\ benefits\ for\ neighbours|spikeball\ pass\ benefit\ for\ guests|spikeball\ pass\ benefits\ for\ guests|spikeball\ pass\ benefit\ for\ visitors|spikeball\ pass\ benefits\ for\ visitors|spikeball\ pass\ benefit\ lounge|spikeball\ pass\ benefits\ lounge|spikeball\ pass\ benefit\ room|spikeball\ pass\ benefits\ room|spikeball\ pass\ benefit\ space|spikeball\ pass\ benefits\ space|spikeball\ pass\ benefit\ area|spikeball\ pass\ benefits\ area|spikeball\ pass\ benefit\ zone|spikeball\ pass\ benefits\ zone|spikeball\ pass\ benefit\ corner|spikeball\ pass\ benefits\ corner|spikeball\ pass\ benefit\ hub|spikeball\ pass\ benefits\ hub|spikeball\ pass\ benefit\ club|spikeball\ pass\ benefits\ club|spikeball\ pass\ benefit\ \$4000|spikeball\ pass\ benefits\ \$4000|spikeball\ pass\ benefit\ worth\ \$4000|spikeball\ pass\ benefits\ worth\ \$4000|spikeball\ pass\ benefit\ up\ to\ \$4000|spikeball\ pass\ benefits\ up\ to\ \$4000|spikeball\ pass\ benefit\ \$725|spikeball\ pass\ benefits\ \$725|spikeball\ pass\ benefit\ \$775|spikeball\ pass\ benefits\ \$775|spikeball\ pass\ benefit\ every\ fortnight|spikeball\ pass\ benefits\ every\ fortnight|spikeball\ pass\ benefit\ fortnightly|spikeball\ pass\ benefits\ fortnightly|spikeball\ pass\ benefit\ biweekly|spikeball\ pass\ benefits\ biweekly|spikeball\ pass\ benefit\ every\ two\ weeks|spikeball\ pass\ benefits\ every\ two\ weeks|spikeball\ pass\ benefit\ every\ two\ months|spikeball\ pass\ benefits\ every\ two\ months|spikeball\ pass\ benefit\~|spikeball\ pass\ benefits\~|spikeball\ pass\ benefit\*|spikeball\ pass\ benefits\*|spikeball\ pass\ benefit\ for\ landlords|spikeball\ pass\ benefits\ for\ landlords|spikeball\ pass\ benefit\ for\ landladies|spikeball\ pass\ benefits\ for\ landladies|spikeball\ pass\ benefit\ for\ tenants|spikeball\ pass\ benefits\ for\ tenants|spikeball\ pass\ benefit\ for\ renters|spikeball\ pass\ benefits\ for\ renters|spikeball\ pass\ benefit\ for\ homeowners|spikeball\ pass\ benefits\ for\ homeowners|spikeball\ pass\ benefit\ for\ residents|spikeball\ pass\ benefits\ for\ residents|spikeball\ pass\ benefit\ for\ occupants|spikeball\ pass\ benefits\ for\ occupants|spikeball\ pass\ benefit\ for\ dwellers|spikeball\ pass\ benefits\ for\ dwellers|spikeball\ pass\ benefit\ for\ lodgers|spikeball\ pass\ benefits\ for\ lodgers|spikeball\ pass\ benefit\ for\ boarders|spikeball\ pass\ benefits\ for\ boarders|spikeball\ pass\ benefit\ arena|spikeball\ pass\ benefits\ arena|spikeball\ pass\ benefit\ stadium|spikeball\ pass\ benefits\ stadium|spikeball\ pass\ benefit\ venue|spikeball\ pass\ benefits\ venue|spikeball\ pass\ benefit\ campus|spikeball\ pass\ benefits\ campus|spikeball\ pass\ benefit\ facility|spikeball\ pass\ benefits\ facility|spikeball\ pass\ benefit\ complex|spikeball\ pass\ benefits\ complex|spikeball\ pass\ benefit\ pavilion|spikeball\ pass\ benefits\ pavilion|spikeball\ pass\ benefit\ terrace|spikeball\ pass\ benefits\ terrace|spikeball\ pass\ benefit\ balcony|spikeball\ pass\ benefits\ balcony|spikeball\ pass\ benefit\ deck|spikeball\ pass\ benefits\ deck|spikeball\ pass\ benefit\ patio|spikeball\ pass\ benefits\ patio|spikeball\ pass\ benefit\ \$4500|spikeball\ pass\ benefits\ \$4500|spikeball\ pass\ benefit\ worth\ \$4500|spikeball\ pass\ benefits\ worth\ \$4500|spikeball\ pass\ benefit\ up\ to\ \$4500|spikeball\ pass\ benefits\ up\ to\ \$4500|spikeball\ pass\ benefit\ \$825|spikeball\ pass\ benefits\ \$825|spikeball\ pass\ benefit\ \$875|spikeball\ pass\ benefits\ \$875|spikeball\ pass\ benefit\ each\ quarter|spikeball\ pass\ benefits\ each\ quarter|spikeball\ pass\ benefit\ per\ quarter|spikeball\ pass\ benefits\ per\ quarter|spikeball\ pass\ benefit\ every\ semester|spikeball\ pass\ benefits\ every\ semester|spikeball\ pass\ benefit\ each\ semester|spikeball\ pass\ benefits\ each\ semester|spikeball\ pass\ benefit\ per\ semester|spikeball\ pass\ benefits\ per\ semester|spikeball\ pass\ benefit\ every\ trimester|spikeball\ pass\ benefits\ every\ trimester|spikeball\ pass\ benefit\^|spikeball\ pass\ benefits\^|spikeball\ pass\ benefit\#|spikeball\ pass\ benefits\#|spikeball\ pass\ benefit@|spikeball\ pass\ benefits@|•spikeball\ pass\ benefit|•spikeball\ pass\ benefits|\*\ spikeball\ pass\ benefit|\*\ spikeball\ pass\ benefits|>\ spikeball\ pass\ benefit|>\ spikeball\ pass\ benefits|—\ spikeball\ pass\ benefit|—\ spikeball\ pass\ benefits|–\ spikeball\ pass\ benefit|–\ spikeball\ pass\ benefits|enjoy\ spikeball\ pass\ benefit|enjoy\ spikeball\ pass\ benefits|enjoy\ spikeball\ pass\ benefit\ program|enjoy\ spikeball\ pass\ benefits\ program|get\ spikeball\ pass\ benefit|get\ spikeball\ pass\ benefits|get\ spikeball\ pass\ benefit\ program|get\ spikeball\ pass\ benefits\ program|receive\ spikeball\ pass\ benefit|receive\ spikeball\ pass\ benefits|receive\ spikeball\ pass\ benefit\ program|receive\ spikeball\ pass\ benefits\ program|offering\ spikeball\ pass\ benefit|offering\ spikeball\ pass\ benefits|offering\ spikeball\ pass\ benefit\ program|offering\ spikeball\ pass\ benefits\ program|providing\ spikeball\ pass\ benefit|providing\ spikeball\ pass\ benefits|providing\ spikeball\ pass\ benefit\ program|providing\ spikeball\ pass\ benefits\ program|featuring\ spikeball\ pass\ benefit|featuring\ spikeball\ pass\ benefits|featuring\ spikeball\ pass\ benefit\ program|featuring\ spikeball\ pass\ benefits\ program|spikeball\ pass\ benefit\ \&\ rewards|spikeball\ pass\ benefits\ \&\ rewards|spikeball\ pass\ benefit\ \+\ rewards|spikeball\ pass\ benefits\ \+\ rewards|spikeball\ pass\ benefit\ \&\ savings|spikeball\ pass\ benefits\ \&\ savings|spikeball\ pass\ benefit\ \+\ savings|spikeball\ pass\ benefits\ \+\ savings|spikeball\ pass\ benefit\ \&\ discounts|spikeball\ pass\ benefits\ \&\ discounts|spikeball\ pass\ benefit\ \+\ discounts|spikeball\ pass\ benefits\ \+\ discounts|‹spikeball\ pass\ benefit›|‹spikeball\ pass\ benefits›|„spikeball\ pass\ benefit“|„spikeball\ pass\ benefits“|〈spikeball\ pass\ benefit〉|〈spikeball\ pass\ benefits〉|​spikeball\ pass\ benefit|​spikeball\ pass\ benefits|spikeball\ pass\ benefit​|spikeball\ pass\ benefits​|⁠spikeball\ pass\ benefit|⁠spikeball\ pass\ benefits|spikeball\ pass\ benefit⁠|spikeball\ pass\ benefits⁠|﻿spikeball\ pass\ benefit|﻿spikeball\ pass\ benefits|spikeball\ pass\ benefit﻿|spikeball\ pass\ benefits﻿|great\ spikeball\ pass\ benefit|great\ spikeball\ pass\ benefits|great\ spikeball\ pass\ benefit\ program|discounted\ spikeball\ pass\ benefit|discounted\ spikeball\ pass\ benefits|discounted\ spikeball\ pass\ benefit\ program|employer\-paid\ spikeball\ pass\ benefit|employer\-paid\ spikeball\ pass\ benefits|employer\-paid\ spikeball\ pass\ benefit\ program|company\-paid\ spikeball\ pass\ benefit|company\-paid\ spikeball\ pass\ benefits|company\-paid\ spikeball\ pass\ benefit\ program|exclusive\ spikeball\ pass\ benefit|exclusive\ spikeball\ pass\ benefits|exclusive\ spikeball\ pass\ benefit\ program|premium\ spikeball\ pass\ benefit|premium\ spikeball\ pass\ benefits|premium\ spikeball\ pass\ benefit\ program|spikeball\ pass\ benefit\ after\ probation|spikeball\ pass\ benefits\ after\ probation|spikeball\ pass\ benefit\ for\ part\-time\ employees|spikeball\ pass\ benefits\ for\ part\-time\ employees|spikeball\ pass\ benefit\ for\ full\-time\ employees|spikeball\ pass\ benefits\ for\ full\-time\ employees|spikeball\ pass\ benefit\?\?|spikeball\ pass\ benefits\?\?|spikeball\ pass\ benefits!\?|spikeball\ pass\ benefit\ for\ customers|spikeball\ pass\ benefits\ for\ customers|spikeball\ pass\ benefit\ for\ clients|spikeball\ pass\ benefits\ for\ clients|spikeball\ pass\ benefits\ for\ members|spikeball\ pass\ benefit\ for\ subscribers|spikeball\ pass\ benefits\ for\ subscribers|spikeball\ pass\ benefit\ for\ patrons|spikeball\ pass\ benefits\ for\ patrons|spikeball\ pass\ benefit\ for\ shoppers|spikeball\ pass\ benefits\ for\ shoppers|spikeball\ pass\ benefit\ for\ buyers|spikeball\ pass\ benefits\ for\ buyers|spikeball\ pass\ benefit\ for\ users|spikeball\ pass\ benefits\ for\ users|spikeball\ pass\ benefit\ studio|spikeball\ pass\ benefits\ studio|spikeball\ pass\ benefit\ gymnasium|spikeball\ pass\ benefits\ gymnasium|spikeball\ pass\ benefit\ courtyard|spikeball\ pass\ benefits\ courtyard|spikeball\ pass\ benefit\ garden|spikeball\ pass\ benefits\ garden|spikeball\ pass\ benefit\ rooftop|spikeball\ pass\ benefits\ rooftop|spikeball\ pass\ benefit\ clubhouse|spikeball\ pass\ benefits\ clubhouse|spikeball\ pass\ benefit\ lodge|spikeball\ pass\ benefits\ lodge|spikeball\ pass\ benefit\ resort|spikeball\ pass\ benefits\ resort|spikeball\ pass\ benefit\ \$5000|spikeball\ pass\ benefits\ \$5000|spikeball\ pass\ benefit\ worth\ \$5000|spikeball\ pass\ benefits\ worth\ \$5000|spikeball\ pass\ benefit\ up\ to\ \$5000|spikeball\ pass\ benefits\ up\ to\ \$5000|spikeball\ pass\ benefit\ \$925|spikeball\ pass\ benefits\ \$925|spikeball\ pass\ benefit\ \$975|spikeball\ pass\ benefits\ \$975|spikeball\ pass\ benefit\ per\ annum|spikeball\ pass\ benefits\ per\ annum|spikeball\ pass\ benefit\ each\ trimester|spikeball\ pass\ benefits\ each\ trimester|spikeball\ pass\ benefit\ per\ trimester|spikeball\ pass\ benefits\ per\ trimester|spikeball\ pass\ benefit\ every\ academic\ year|spikeball\ pass\ benefits\ every\ academic\ year|spikeball\ pass\ benefit\ each\ academic\ year|spikeball\ pass\ benefits\ each\ academic\ year|claim\ spikeball\ pass\ benefit|claim\ spikeball\ pass\ benefits|redeem\ spikeball\ pass\ benefit|redeem\ spikeball\ pass\ benefits|unlock\ spikeball\ pass\ benefit|unlock\ spikeball\ pass\ benefits|access\ spikeball\ pass\ benefit|access\ spikeball\ pass\ benefits|explore\ spikeball\ pass\ benefit|explore\ spikeball\ pass\ benefits|discover\ spikeball\ pass\ benefit|discover\ spikeball\ pass\ benefits|spikeball\ pass\ benefit\ \&\ bonuses|spikeball\ pass\ benefits\ \&\ bonuses|spikeball\ pass\ benefit\ \+\ bonuses|spikeball\ pass\ benefits\ \+\ bonuses|spikeball\ pass\ benefit\ \&\ offers|spikeball\ pass\ benefits\ \&\ offers|spikeball\ pass\ benefit\ \+\ offers|spikeball\ pass\ benefits\ \+\ offers|spikeball\ pass\ benefit\ \&\ deals|spikeball\ pass\ benefits\ \&\ deals|spikeball\ pass\ benefit\ \+\ deals|spikeball\ pass\ benefits\ \+\ deals|《spikeball\ pass\ benefit》|《spikeball\ pass\ benefits》|「spikeball\ pass\ benefit」|「spikeball\ pass\ benefits」|【spikeball\ pass\ benefit】|【spikeball\ pass\ benefits】|spikeball\ pass\ benefit%|spikeball\ pass\ benefits%|our\ weekly\ spikeball\ pass\ benefit|our\ weekly\ spikeball\ pass\ benefits|our\ monthly\ spikeball\ pass\ benefit|our\ monthly\ spikeball\ pass\ benefits|spikeball\ pass\ benefits\ of\ \$75|weekly\ spikeball\ pass\ benefits\ package|spikeball\ pass\ benefit\ for\ casual\ staff|spikeball\ pass\ benefits\ for\ casual\ staff|spikeball\ pass\ benefit\ for\ agency\ staff|spikeball\ pass\ benefits\ for\ agency\ staff|spikeball\ pass\ benefit\ for\ associates|spikeball\ pass\ benefits\ for\ associates|spikeball\ pass\ benefit\ for\ consultants|spikeball\ pass\ benefits\ for\ consultants|spikeball\ pass\ benefit\ for\ bar\ staff|spikeball\ pass\ benefits\ for\ bar\ staff|spikeball\ pass\ benefit\ for\ leadership|spikeball\ pass\ benefits\ for\ leadership|spikeball\ pass\ benefit\ for\ supervisors|spikeball\ pass\ benefits\ for\ supervisors|spikeball\ pass\ benefit\ of\ 200\ dollars|spikeball\ pass\ benefits\ of\ 200\ dollars|spikeball\ pass\ benefit\ for\ employees\ only|spikeball\ pass\ benefits\ for\ employees\ only|spikeball\ pass\ benefit\ \-\ free|spikeball\ pass\ benefits\ \-\ free|spikeball\ pass\ benefit\ starting\ now|spikeball\ pass\ benefits\ starting\ now|unlimited\ spikeball\ pass\ benefit|unlimited\ spikeball\ pass\ benefits|unlimited\ spikeball\ pass\ benefit\ program|full\ spikeball\ pass\ benefit|full\ spikeball\ pass\ benefits|full\ spikeball\ pass\ benefit\ program|comprehensive\ spikeball\ pass\ benefit|comprehensive\ spikeball\ pass\ benefits|comprehensive\ spikeball\ pass\ benefit\ program|onsite\ spikeball\ pass\ benefit|onsite\ spikeball\ pass\ benefits|onsite\ spikeball\ pass\ benefit\ program|on\-site\ spikeball\ pass\ benefit|on\-site\ spikeball\ pass\ benefits|on\-site\ spikeball\ pass\ benefit\ program|spikeball\ pass\ benefit\ programme|spikeball\ pass\ benefits\ programme|spikeball\ pass\ benefit\ programmes|spikeball\ pass\ benefit\ \(annual\)|spikeball\ pass\ benefits\ \(annual\)|spikeball\ pass\ benefit\ covered|spikeball\ pass\ benefits\ covered|spikeball\ pass\ benefit\ upon\ joining|spikeball\ pass\ benefits\ upon\ joining|spikeball\ pass\ benefit\ on\ joining|spikeball\ pass\ benefit\ when\ you\ join|spikeball\ pass\ benefit\ program:|spikeball\ pass\ benefit\ program\?|spikeball\ pass\ benefits\ program:|\*\*spikeball\ pass\ benefit\ program\*\*|\*spikeball\ pass\ benefit\ program\*|spikeball\ pass\ benefit\ deals|spikeball\ pass\ benefit\ offers|spikeball\ pass\ benefits\ deals|spikeball\ pass\ benefits\ offers|spikeball\ pass\ benefit\ included\?|spikeball\ pass\ benefits\ included\?|spikeball\ passes\ benefit|spikeball\ passes\ benefits|spikeball\ pass\ benefit\ guaranteed|spikeball\ pass\ benefits\ guaranteed|spikeball\ pass\ benefit\ on\ us|spikeball\ pass\ benefits\ on\ us|spikeball\ pass\ benefit\ too|spikeball\ pass\ benefits\ too|spikeball\ pass\ benefit\ in\ pay|spikeball\ pass\ benefits\ in\ pay|spikeball\ pass\ benefit\ \(level\ 2\)|spikeball\ pass\ benefits\ \(level\ 2\)|spikeball\ pass\ benefit\ level\ 2|spikeball\ pass\ benefits\ level\ 2|spikeball\ pass\ benefit\ \(level\ 3\)|spikeball\ pass\ benefit\ level\ 3|spikeball\ pass\ benefit\ \(optional\)|spikeball\ pass\ benefits\ \(optional\)|spikeball\ pass\ benefit\ \(voluntary\)|spikeball\ pass\ benefits\ \(voluntary\)|spikeball\ pass\ benefit\ \(elective\)|spikeball\ pass\ benefits\ \(elective\)|spikeball\ pass\ benefit\ \(extra\)|spikeball\ pass\ benefits\ \(extra\)|spikeball\ pass\ benefit\ \(bonus\)|spikeball\ pass\ benefits\ \(bonus\)|spikeball\ pass\ benefit\ \(additional\)|spikeball\ pass\ benefits\ \(additional\)|spikeball\ pass\ benefit\ \(available\)|spikeball\ pass\ benefits\ \(available\)|spikeball\ pass\ benefit\ \(offered\)|spikeball\ pass\ benefits\ \(offered\)|spikeball\ pass\ benefit\ \(provided\)|spikeball\ pass\ benefits\ \(provided\)|spikeball\ pass\ benefit\ \(complimentary\)|spikeball\ pass\ benefits\ \(complimentary\)|spikeball\ pass\ benefit\ \(free\ of\ charge\)|spikeball\ pass\ benefits\ \(free\ of\ charge\)|spikeball\ pass\ benefit\ \(at\ no\ cost\)|spikeball\ pass\ benefits\ \(at\ no\ cost\)|spikeball\ pass\ benefit\ \(where\ applicable\)|spikeball\ pass\ benefits\ \(where\ applicable\)|spikeball\ pass\ benefit\ \(subject\ to\ availability\)|spikeball\ pass\ benefits\ \(subject\ to\ availability\)|spikeball\ pass\ benefit\ \(terms\ apply\)|spikeball\ pass\ benefits\ \(terms\ apply\)|spikeball\ pass\ benefit\ optional|spikeball\ pass\ benefits\ optional|optional\ spikeball\ pass\ benefit|optional\ spikeball\ pass\ benefits|spikeball\ pass\ optional\ benefit|spikeball\ pass\ optional\ benefits|spikeball\ pass\ benefit\ as\ an\ extra|spikeball\ pass\ benefits\ as\ an\ extra|spikeball\ pass\ benefit\ as\ a\ bonus|spikeball\ pass\ benefits\ as\ a\ bonus|spikeball\ pass\ benefit\ where\ applicable|spikeball\ pass\ benefits\ where\ applicable|spikeball\ pass\ benefit\ subject\ to\ availability|spikeball\ pass\ benefits\ subject\ to\ availability|spikeball\ pass\ benefit\ terms\ apply|spikeball\ pass\ benefits\ terms\ apply|spikeball\ pass\ benefit\ at\ no\ extra\ cost|spikeball\ pass\ benefits\ at\ no\ extra\ cost|spikeball\ pass\ benefit\ free\ of\ charge|spikeball\ pass\ benefits\ free\ of\ charge)[.!)]?$/.test(x));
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
