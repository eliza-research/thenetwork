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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:bandy\ pass\ benefit|bandy\ pass\ benefit\ program|bandy\ pass\ provided\ benefit|bandy\ pass\ allowance\ benefit|bandy\ pass\ stipend\ benefit|bandy\ pass\ coverage\ benefit|bandy\ pass\ perk\ benefit\ program|bandy\ pass\ access\ benefit\ program|bandy\ pass\ benefit\ provided|employee\ bandy\ pass\ benefit|bandy\ pass\ benefit\ program\ provided|bandy\ pass\ benefits|bandy\ pass\ benefit\ included|bandy\ pass\ benefit\ package|includes\ bandy\ pass\ benefit|free\ bandy\ pass\ benefit|bandy\ pass\ benefit\-program|bandy\-pass\ benefit\-program|bandy\ pass\ benefit\ plan|bandy\ pass\ benefit\ offered|bandy\ pass\ benefits\ program|bandy\ pass\-benefit|bandy\-pass\ benefit|bandy\-pass\-benefit|bandy\ pass\-benefit\ program|bandy\ pass\ benefits\ package|employee\ bandy\ pass\ benefits|bandy\ pass\ benefits\ included|bandy\-pass\ benefits|bandy\ pass\ benefits\ plan|bandy\ pass\ benefits\ offered|includes\ bandy\ pass\ benefits|free\ bandy\ pass\ benefits|a\ bandy\ pass\ benefit|the\ bandy\ pass\ benefit|\(bandy\ pass\ benefit\)|bandy\ pass\ benefit\?|bandy\ pass\ benefit:|bandy\ pass\ benefits\ program\ provided|bandy–pass\ benefit|a\ bandy\ pass\ benefits|the\ bandy\ pass\ benefits|free\ bandy\ pass\ benefits\ program|includes\ bandy\ pass\ benefit\ program|free\ bandy\ pass\ benefit\ program|bandy\ pass\ benefit\ available|bandy\ pass\ benefits\ available|employee\ bandy\ pass\ benefits\ program|our\ bandy\ pass\ benefit|with\ bandy\ pass\ benefit|bandy\ pass–benefit|bandy\ pass\ benefit\ for\ employees|bandy\ pass\ benefits\ for\ employees|bandy\ pass\ benefit\ for\ all\ employees|bandy\ pass\ benefits\ for\ all\ employees|bandy\ pass\ benefit\ for\ staff|bandy\ pass\ benefits\ for\ staff|bandy\ pass\ benefit\ for\ all\ staff|bandy\ pass\ benefits\ for\ all\ staff|bandy—pass\ benefit|bandy\ pass—benefit|bandy—pass\ benefits|bandy\ pass—benefits|bandy–pass\ benefits|bandy\ pass–benefits|bandy\ pass\-benefits|bandy\-pass\-benefits|bandy\ pass\-benefits\ program|bandy\-pass\ benefits\ program|bandy\-pass\ benefit\ program|bandy\-pass\ benefit\ plan|bandy\-pass\ benefits\ plan|bandy\ pass\ benefit\ programs|bandy\ pass\ benefits\ programs|bandy\ pass\ benefits\-program|bandy–pass\ benefit\ program|bandy—pass\ benefit\ program|a\ bandy\ pass\ benefit\ program|the\ bandy\ pass\ benefit\ program|a\ bandy\ pass\ benefits\ program|bandy–pass–benefit|bandy–pass–benefits|bandy—pass—benefit|bandy\ pass\ benefit\ for\ team|bandy\ pass\ benefits\ for\ team|bandy\ pass\ benefit\ for\ the\ team|bandy\ pass\ benefits\ for\ the\ team|including\ bandy\ pass\ benefit|including\ bandy\ pass\ benefits|includes\ a\ bandy\ pass\ benefit|includes\ the\ bandy\ pass\ benefit|including\ a\ bandy\ pass\ benefit|including\ the\ bandy\ pass\ benefit|your\ bandy\ pass\ benefit|bandy\ pass\ benefit\ packages|bandy\ pass\ benefit\ plans|bandy\ pass\ benefits\ packages|bandy\ pass\ benefits\ plans|bandy\ pass\ benefit\ for\ everyone|bandy\ pass\ benefits\ for\ everyone|bandy\ pass\ benefit\ for\ members|bandy\ pass\ benefit\ for\ workers|bandy—pass—benefits|bandy\ pass\ benefit\ for\ team\ members|bandy\ pass\ benefits\ for\ team\ members|bandy\ pass\ benefit\ for\ the\ team\ members|bandy\ pass\ benefits\ for\ the\ team\ members|bandy\ pass\ benefit\ for\ all\ team\ members|bandy\ pass\ benefit\ for\ colleagues|bandy\ pass\ benefits\ for\ colleagues|bandy\ pass\ benefit\ for\ teammates|bandy\ pass\ benefits\ for\ teammates|bandy\ pass\ benefits\ for\ workers|bandy\ pass\ benefit\ for\ all\ workers|bandy\ pass\ benefit\ for\ personnel|bandy\ pass\ benefits\ for\ personnel|bandy\ pass\ benefits\ for\ all\ workers|bandy\ pass\ benefits\ for\ all\ team\ members|bandy\ pass\ benefit\ for\ all\ colleagues|bandy\ pass\ benefits\ for\ all\ colleagues|bandy\ pass\ benefit\ for\ all\ teammates|bandy\ pass\ benefits\ for\ all\ teammates|bandy\ pass\ benefit\ for\ all\ personnel|bandy\ pass\ benefits\ for\ all\ personnel|bandy\ pass\ benefits\ for\ all\ members|bandy\ pass\ benefit\ for\ all\ members|bandy\ pass\ benefit\ program\ for\ employees|bandy\ pass\ benefits\ program\ for\ employees|bandy\ pass\ benefit\ plan\ for\ staff|bandy\ pass\ benefits\ plan\ for\ staff|bandy\ pass\ benefit\ program\ for\ staff|bandy\ pass\ benefit\ plan\ for\ employees|bandy\ pass\ benefits\ program\ for\ staff|bandy\ pass\ benefits\ plan\ for\ employees|bandy\ pass\ benefit\ for\ our\ staff|bandy\ pass\ benefits\ for\ our\ staff|bandy\ pass\ benefit\ for\ our\ team|bandy\ pass\ benefits\ for\ our\ team|bandy\ pass\ benefit\ for\ our\ employees|employee\ bandy\ pass\ benefit\ program|employee\ bandy\ pass\ benefit\ plan|employees\ bandy\ pass\ benefit\ program|staff\ bandy\ pass\ benefit\ program|monthly\ bandy\ pass\ benefit|monthly\ bandy\ pass\ benefits|monthly\ bandy\ pass\ benefit\ program|monthly\ bandy\ pass\ benefits\ program|monthly\ bandy\ pass\ benefit\ plan|monthly\ bandy\ pass\ benefits\ plan|free\ bandy\ pass\ benefit\ plan|free\ bandy\ pass\ benefits\ plan|bandy\ pass\ benefit\ plan\ provided|bandy\ pass\ benefits\ plan\ provided|bandy\ pass\ benefit\ package\ provided|our\ bandy\ pass\ benefits|bandy\-pass\ benefit\ for\ staff|bandy\-pass\ benefits\ for\ staff|bandy\-pass\ benefit\ for\ employees|bandy\-pass\ benefit\ for\ team|bandy\-pass\ benefit\ for\ all\ employees|bandy\-pass\ benefit\ for\ all\ staff|bandy\ pass\ benefit\ for\ contractors|bandy\ pass\ benefits\ for\ contractors|bandy\ pass\ benefit\ scheme|bandy\ pass\ benefits\ scheme|a\ bandy\-pass\-benefit|a\ bandy\-pass\ benefit|a\ bandy\ pass\-benefit|the\ bandy\-pass\-benefit|the\ bandy\-pass\ benefits|the\ bandy\ pass\-benefits|the\ bandy\-pass\-benefits|bandy\-pass\ benefits\ programs|bandy\-pass\-benefits\ programs|bandy\ pass\-benefits\ programs|annual\ bandy\ pass\ benefit|annual\ bandy\ pass\ benefits|annual\ bandy\ pass\ benefit\ program|annual\ bandy\ pass\ benefit\ plan|bandy\ pass\ benefit\ for\ interns|bandy\ pass\ benefits\ for\ interns|bandy\ pass\ benefit\ program\ for\ interns|generous\ bandy\ pass\ benefit|generous\ bandy\ pass\ benefits|bandy\ pass\ benefit\ for\ you|bandy\ pass\ benefits\ for\ you|with\ a\ bandy\ pass\ benefit|with\ a\ bandy\ pass\ benefits|bandy\ pass\ benefit\ program\ for\ team|bandy\ pass\ benefits\ program\ for\ team|bandy\ pass\ benefit\ plan\ for\ team|bandy\ pass\ benefits\ plan\ for\ team|bandy\ pass\ benefit\ program\ for\ the\ team|bandy\ pass\ benefit\ plan\ for\ the\ team|bandy\ pass\ benefit\ program\ for\ our\ team|bandy\ pass\ benefit\ plan\ for\ our\ team|bandy\ pass\ benefit\ package\ for\ team|bandy\ pass\ benefits\ package\ for\ team|bandy\ pass\ benefit\ programs\ for\ team|bandy\ pass\ benefit\ plans\ for\ team|bandy\ pass\ benefit\ for\ new\ hires|bandy\ pass\ benefits\ for\ new\ hires|bandy\ pass\ benefit\ program\ for\ new\ hires|quarterly\ bandy\ pass\ benefit|quarterly\ bandy\ pass\ benefits|quarterly\ bandy\ pass\ benefit\ program|quarterly\ bandy\ pass\ benefit\ plan|bandy\ passs\ benefit|bandy\ passs\ benefits|bandy\ pass\ benefit\ monthly|bandy\ pass\ benefits\ monthly|wellness\ bandy\ pass\ benefit|bandy\ pass\ benefit\.\.\.|bandy\ pass\ benefit\ program\ for\ all\ employees|bandy\ pass\ benefit\ plan\ for\ all\ staff|bandy\ pass\ benefit\ package\ for\ employees|bandy\ pass\ benefit\ program\ for\ contractors|bandy\ pass\ benefit\ scheme\ for\ employees|bandy\ pass\ benefit\ available\ for\ employees|bandy\ pass\ benefit\ included\ for\ staff|bandy\ pass\ benefit\ stipend|bandy\ pass\ benefit\ of\ \$100|bandy\ pass\ benefits\ program\ for\ all\ employees|bandy\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ bandy\ pass\ benefit|free\ monthly\ bandy\ pass\ benefits|monthly\ free\ bandy\ pass\ benefit|free\ weekly\ bandy\ pass\ benefit|free\ annual\ bandy\ pass\ benefit|free\ quarterly\ bandy\ pass\ benefit|weekly\ bandy\ pass\ benefit|weekly\ bandy\ pass\ benefits|daily\ bandy\ pass\ benefit|daily\ bandy\ pass\ benefits|generous\ bandy\ pass\ benefit\ program|generous\ bandy\ pass\ benefits\ program|generous\ bandy\ pass\ benefit\ plan|generous\ bandy\ pass\ benefit\ package|monthly\ bandy\ pass\ benefit\ package|monthly\ bandy\ pass\ benefits\ package|annual\ bandy\ pass\ benefit\ package|quarterly\ bandy\ pass\ benefit\ package|weekly\ bandy\ pass\ benefit\ package|monthly\ bandy\ pass\ stipend\ benefit|bandy\ pass\ benefit\ entitlement|bandy\ pass\ benefits\ entitlement|bandy\ pass\ benefit\ offer|bandy\ pass\ benefits\ offer|bandy\ pass\ benefit\ perk|bandy\ pass\ benefits\ perk|bandy\ pass\ benefit\ available\ for\ staff|bandy\ pass\ benefit\ \(included\)|bandy\ pass\ benefits\ \(included\)|free\ bandy\ pass\ benefit\ for\ staff|free\ bandy\ pass\ benefits\ for\ staff|free\ bandy\ pass\ benefit\ for\ employees|free\ bandy\ pass\ benefits\ for\ employees|free\ bandy\ pass\ benefit\ for\ team|free\ bandy\ pass\ benefit\ for\ all\ staff|free\ bandy\ pass\ benefit\ for\ our\ staff|free\ bandy\ pass\ benefit\ for\ our\ team|our\ bandy\ pass\ benefit\ program|our\ bandy\ pass\ benefits\ program|our\ bandy\ pass\ benefit\ plan|our\ bandy\ pass\ benefits\ plan|our\ bandy\ pass\ benefit\ package|our\ bandy\ pass\ benefits\ package|your\ bandy\ pass\ benefit\ program|your\ bandy\ pass\ benefit\ plan|bandy\ pass\ benefit\ for\ remote\ staff|bandy\ pass\ benefits\ for\ remote\ staff|bandy\ pass\ benefit\ for\ remote\ employees|bandy\ pass\ benefits\ for\ remote\ employees|bandy\ pass\ benefit\ for\ remote\ team|bandy\ pass\ benefit\ for\ remote\ workers|bandy\ pass\ benefit\ for\ remote\ team\ members|remote\ bandy\ pass\ benefit|remote\ bandy\ pass\ benefits|remote\ bandy\ pass\ benefit\ program|bandy\ pass\ benefit\ for\ hybrid\ staff|bandy\ pass\ benefit\ for\ hybrid\ employees|hybrid\ bandy\ pass\ benefit|bandy\ pass\ benefit\ for\ on\-site\ staff|staff\ bandy\ pass\ benefit|staff\ bandy\ pass\ benefits|bandy\ pass\ benefit\ schemes|bandy\ pass\ benefits\ schemes|bandy\ pass\ benefit\ of\ \$50|bandy\ pass\ benefits\ of\ \$50|bandy\ pass\ benefit\ of\ \$25|bandy\ pass\ benefit\ of\ \$200|monthly\ free\ bandy\ pass\ benefits|free\ monthly\ bandy\ pass\ benefit\ program|with\ bandy\ pass\ benefits|with\ the\ bandy\ pass\ benefit|with\ the\ bandy\ pass\ benefits|our\ bandy\ pass\ benefit\ for\ staff|our\ bandy\ pass\ benefits\ for\ staff|our\ bandy\ pass\ benefit\ for\ employees|our\ bandy\ pass\ benefit\ for\ team|your\ bandy\ pass\ benefit\ for\ staff|bandy\ pass\ benefits\ provided|bandy\ pass\ benefit\ provided\ for\ staff|weekly\ bandy\ pass\ benefit\ program|weekly\ bandy\ pass\ benefits\ program|weekly\ bandy\ pass\ benefit\ plan|daily\ bandy\ pass\ benefit\ program|bandy\ pass\ benefit\ for\ part\-timers|bandy\ pass\ benefits\ for\ part\-timers|bandy\ pass\ benefit\ for\ part\-time\ staff|bandy\ pass\ benefit\ for\ full\-time\ staff|complimentary\ bandy\ pass\ benefit|complimentary\ bandy\ pass\ benefits|bandy\ pass\ benefit\ for\ vendors|bandy\ pass\ benefits\ for\ vendors|bandy\ pass\ benefit\ onsite|bandy\ pass\ benefits\ onsite|bandy\ pass\ benefit\ on\-site|bandy\ pass\ benefit\ for\ seasonal\ staff|bandy\ pass\ benefits\ for\ seasonal\ staff|bandy\ pass\ benefit\ for\ temporary\ staff|bandy\ pass\ benefits\ for\ temporary\ staff|bandy\ pass\ benefit\ for\ contract\ staff|bandy\ pass\ benefits\ for\ contract\ staff|bandy\ pass\ benefits\ for\ on\-site\ staff|bandy\ pass\ benefits\ for\ on\-site\ employees|bandy\ pass\ benefits\ for\ hybrid\ staff|bandy\ pass\ benefits\ for\ hybrid\ employees|bandy\ pass\ benefit\ for\ hybrid\ team|bandy\ pass\ benefits\ for\ hybrid\ team|bandy\ pass\ benefits\ for\ remote\ workers|bandy\ pass\ benefit\ for\ on\-site\ team|bandy\ pass\ benefits\ for\ on\-site\ team|bandy\ pass\ benefit\ for\ on\-site\ workers|bandy\ pass\ benefits\ for\ on\-site\ workers|bandy\ pass\ benefit\ included\ for\ everyone|bandy\ pass\ benefits\ included\ for\ everyone|bandy\ pass\ benefit\ \(free\)|bandy\ pass\ benefits\ \(free\)|bandy\ pass\ benefit\ for\ seasonal\ employees|bandy\ pass\ benefit\ for\ temporary\ employees|seasonal\ bandy\ pass\ benefit|temporary\ bandy\ pass\ benefit|bandy\ pass\ benefit\ for\ seasonal\ workers|bandy\ pass\ benefits\ for\ seasonal\ workers|bandy\ pass\ benefit\ for\ contract\ workers|bandy\ pass\ benefits\ for\ contract\ workers|bandy\ pass\ benefit\ for\ hybrid\ workers|bandy\ pass\ benefits\ for\ hybrid\ workers|bandy\ pass\ benefit\ options|bandy\ pass\ benefits\ options|bandy\ pass\ benefit\ option|bandy\ pass\ benefit\ for\ volunteers|bandy\ pass\ benefits\ for\ volunteers|bandy\ pass\ benefits\?|bandy\ pass\ benefits:|bandy\ pass\ benefits\.|bandy\ pass\ benefits!|bandy\ pass\ benefits\)|bandy\ pass\ benefit\ included\ for\ all|employees\ bandy\ pass\ benefit|employees\ bandy\ pass\ benefits|a\ bandy\ pass\ benefit\ for\ employees|a\ bandy\ pass\ benefit\ for\ staff|the\ bandy\ pass\ benefit\ for\ employees|the\ bandy\ pass\ benefit\ for\ staff|bandy\ pass\ benefit\ for\ the\ whole\ team|bandy\ pass\ benefits\ for\ the\ whole\ team|bandy\ pass\ benefit\ for\ everybody|bandy\ pass\ benefits\ for\ everybody|paid\ bandy\ pass\ benefit|paid\ bandy\ pass\ benefits|bandy\ pass\ benefit\ reimbursement|bandy\ pass\ benefits\ reimbursement|bandy\ pass\ benefit\ for\ new\ staff|bandy\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ bandy\ pass\ benefit|includes\ generous\ bandy\ pass\ benefit|bandy\ pass\ benefit\ for\ new\ employees|bandy\ pass\ benefits\ for\ new\ employees|bandy\ pass\ benefit\ for\ all|bandy\ pass\ benefits\ for\ all|bandy\ pass\ benefit\ for\ the\ staff|bandy\ pass\ benefits\ for\ the\ staff|bandy\ pass\ benefit\ for\ the\ employees|bandy\ pass\ benefits\ for\ the\ employees|bandy\ pass\ benefit\ for\ people|bandy\ pass\ benefits\ for\ people|bandy\ pass\ benefit\ for\ the\ office|bandy\ pass\ benefits\ for\ the\ office|offers\ bandy\ pass\ benefit|offers\ bandy\ pass\ benefits|bandy\ pass\ benefit\ at\ no\ cost|bandy\ pass\ benefits\ at\ no\ cost|bandy\ pass\ benefit\ annually|bandy\ pass\ benefits\ annually|bandy\ pass\ benefit\ yearly|bandy\ pass\ benefits\ yearly|bandy\ pass\ benefit\ for\ staff\ members|bandy\ pass\ benefits\ for\ staff\ members|bandy\ pass\ benefit\ of\ \$75|bandy\ pass\ benefit\ of\ \$150|bandy\ pass\ benefit\ of\ \$1000|yearly\ bandy\ pass\ benefit|yearly\ bandy\ pass\ benefits|we\ offer\ a\ bandy\ pass\ benefit|we\ offer\ bandy\ pass\ benefit|bandy\ pass\ benefit\ applies|bandy\ pass\ benefits\ apply|bandy\ pass\ benefit\ eligibility|bandy\ pass\ benefits\ eligibility|bandy\ pass\ benefit\ for\ freelancers|bandy\ pass\ benefits\ for\ freelancers|bandy\ pass\ benefit\ for\ gig\ workers|bandy\ pass\ benefit\ for\ shift\ workers|bandy\ pass\ benefit\ for\ night\ staff|bandy\ pass\ benefit\ for\ weekend\ staff|bandy\ pass\ benefit\ for\ hourly\ staff|bandy\ pass\ benefit\ for\ managers|bandy\ pass\ benefit\ for\ directors|bandy\ pass\ benefit\ for\ drivers|bandy\ pass\ benefit\ for\ nurses|bandy\ pass\ benefit\ for\ trainees|bandy\ pass\ benefit\ for\ part\-time\ workers|bandy\ pass\ benefits\ for\ part\-time\ workers|bandy\ pass\ benefit\ for\ full\-time\ workers|bandy\ pass\ benefits\ for\ full\-time\ workers|bandy\ pass\ benefit\ for\ our\ contractors|bandy\ pass\ benefits\ for\ our\ contractors|bandy\ pass\ benefit\ of\ \$250|bandy\ pass\ benefit\ of\ \$300|bandy\ pass\ benefit\ worth\ \$100|bandy\ pass\ benefit\ worth\ \$500|bandy\ pass\ benefit\ up\ to\ \$100|bandy\ pass\ benefits\ up\ to\ \$100|bandy\ pass\ benefit\ \(monthly\)|bandy\ pass\ benefits\ \(monthly\)|bandy\ pass\ benefit\ \(remote\)|bandy\ pass\ benefit\ \(for\ employees\)|bandy\ pass\ benefit\ subsidy|bandy\ pass\ benefit\ discount|bandy\ pass\ benefit\ voucher|subsidized\ bandy\ pass\ benefit|subsidized\ bandy\ pass\ benefits|company\ bandy\ pass\ benefit|company\ bandy\ pass\ benefits|bandy\ pass\ benefit\ –\ program|bandy\ pass\ benefit\ –\ included|bandy\ pass\ benefit!!|bandy\ pass\ benefits!!|bandy\ pass\ benefit!\?|bandy\ pass\ benefit\ for\ students|bandy\ pass\ benefits\ for\ students|bandy\ pass\ benefit\ for\ learners|bandy\ pass\ benefits\ for\ learners|bandy\ pass\ benefit\ for\ pupils|bandy\ pass\ benefit\ for\ teachers|bandy\ pass\ benefit\ for\ parents|bandy\ pass\ benefit\ for\ graduates|bandy\ pass\ benefit\ for\ alumni|bandy\ pass\ benefit\ for\ a\ student|student\ bandy\ pass\ benefit|student\ bandy\ pass\ benefits|bandy\ pass\ benefit\ credit|bandy\ pass\ benefits\ credit|bandy\ pass\ benefit\ credits|bandy\ pass\ benefit\ worth\ \$250|bandy\ pass\ benefits\ worth\ \$250|bandy\ pass\ benefit\ worth\ \$50|bandy\ pass\ benefit\ worth\ \$200|bandy\ pass\ benefit\ worth\ \$75|bandy\ pass\ benefit\ worth\ \$150|bandy\ pass\ benefit\ of\ \$500|bandy\ pass\ benefits\ of\ \$500|bandy\ pass\ benefit\ up\ to\ \$250|bandy\ pass\ benefits\ up\ to\ \$250|bandy\ pass\ benefit\ allowance|bandy\ pass\ benefits\ allowance|bandy\ pass\ benefit\ cashback|bandy\ pass\ benefit\ rebate|bandy\ pass\ benefit\ refund|bandy\ pass\ benefit\-programs|bandy\ pass\ benefits\-programs|bandy\ pass\ benefit\-plans|bandy\ pass\ benefit\-packages|bandy\ pass\ benefit–program|bandy\ pass\ benefit–programs|bandy\ pass\ benefit–plan|bandy\ pass\ benefit–plans|bandy\ pass\ benefit–package|bandy\ pass\ benefit–packages|bandy\ pass\ benefits–program|bandy\ pass\ benefits–programs|bandy\ pass\ benefit—program|bandy\ pass\ benefit—programs|bandy\ pass\ benefit—plan|bandy\ pass\ benefit—package|bandy\ pass\ benefit\ \(staff\)|bandy\ pass\ benefits\ \(staff\)|bandy\ pass\ benefit\ \(employees\)|bandy\ pass\ benefit\ \(team\)|bandy\ pass\ benefit\ \(all\ staff\)|bandy\ pass\ benefit\ \(everyone\)|bandy\ pass\ benefit\ \(for\ staff\)|no\ bandy\ pass\ benefit|no\ bandy\ pass\ benefits|bandy\ pass\ benefit\ policy|bandy\ pass\ benefits\ policy|bandy\ pass\ benefit\ policies|bandy\ pass\ benefits–plan|bandy\ pass\ benefits–plans|bandy\ pass\ benefits–package|bandy\ pass\ benefits–packages|bandy\ pass\ benefits—program|bandy\ pass\ benefits—programs|bandy\ pass\ benefits—plan|bandy\ pass\ benefits—plans|bandy\ pass\ benefits—package|bandy\ pass\ benefits—packages|bandy\ pass\ benefit—plans|bandy\ pass\ benefit—packages|bandy\ pass\ benefit\-perk|bandy\ pass\ benefit\-perks|bandy\ pass\ benefits\-perk|bandy\ pass\ benefit\-scheme|bandy\ pass\ benefit\-schemes|bandy\ pass\ benefit\-option|bandy\ pass\ benefit\-options|bandy\ pass\ benefit\-policy|bandy\ pass\ benefit\-policies|bandy\ pass\ benefit\-entitlement|bandy\ pass\ benefit\-reimbursement|bandy\ pass\ benefit\-stipend|bandy\ pass\ benefit\-allowance|a\ bandy\ pass\ benefit\ plan|a\ bandy\ pass\ benefit\ plans|a\ bandy\ pass\ benefit\ package|a\ bandy\ pass\ benefit\ packages|a\ bandy\ pass\ benefits\ plan|a\ bandy\ pass\ benefits\ package|a\ bandy\ pass\ benefit\ perk|a\ bandy\ pass\ benefit\ scheme|a\ bandy\ pass\ benefit\ policy|the\ bandy\ pass\ benefit\ plan|the\ bandy\ pass\ benefit\ package|the\ bandy\ pass\ benefits\ plan|the\ bandy\ pass\ benefits\ package|the\ bandy\ pass\ benefit\ perk|the\ bandy\ pass\ benefit\ scheme|bandy\ pass\ benefit\ today|bandy\ pass\ benefits\ today|bandy\ pass\ benefit\ now|bandy\ pass\ benefits\ now|bandy\ pass\ benefit\ plan\ today|bandy\ pass\ benefit\ program\ today|bandy\ pass\ benefit\ of\ \$400|bandy\ pass\ benefits\ of\ \$400|bandy\ pass\ benefit\ worth\ \$400|bandy\ pass\ benefits\ worth\ \$400|bandy\ pass\ benefit\ up\ to\ \$400|bandy\ pass\ benefits\ up\ to\ \$400|bandy\ pass\ benefit\ of\ \$600|bandy\ pass\ benefits\ of\ \$600|bandy\ pass\ benefit\ worth\ \$600|bandy\ pass\ benefits\ worth\ \$600|bandy\ pass\ benefit\ up\ to\ \$600|bandy\ pass\ benefits\ up\ to\ \$600|bandy\ pass\ benefit\ of\ \$800|bandy\ pass\ benefits\ of\ \$800|bandy\ pass\ benefit\ worth\ \$800|bandy\ pass\ benefits\ worth\ \$800|bandy\ pass\ benefit\ up\ to\ \$800|bandy\ pass\ benefits\ up\ to\ \$800|bandy\ pass\ benefit\ for\ dads|bandy\ pass\ benefits\ for\ dads|bandy\ pass\ benefit\ for\ fathers|bandy\ pass\ benefits\ for\ fathers|bandy\ pass\ benefits\ for\ parents|bandy\ pass\ benefit\ for\ crew|bandy\ pass\ benefits\ for\ crew|bandy\ pass\ benefit\ for\ aides|bandy\ pass\ benefits\ for\ aides|bandy\ pass\ benefit\ for\ temps|bandy\ pass\ benefits\ for\ temps|bandy\ pass\ benefit\ for\ helpers|bandy\ pass\ benefits\ for\ helpers|bandy\ pass\ benefit\ for\ apprentices|bandy\ pass\ benefits\ for\ apprentices|bandy\ pass\ benefit\ for\ applicants|bandy\ pass\ benefits\ for\ applicants|bandy\ pass\ benefit\ for\ candidates|bandy\ pass\ benefits\ for\ candidates|bandy\ pass\ benefit\ for\ executives|bandy\ pass\ benefits\ for\ executives|bandy\ pass\ benefit\ bonus|bandy\ pass\ benefits\ bonus|bandy\ pass\ benefit\ grant|bandy\ pass\ benefits\ grant|bandy\ pass\ benefit\ points|bandy\ pass\ benefits\ points|bandy\ pass\ benefit\ reward|bandy\ pass\ benefits\ reward|bandy\ pass\ benefit\ coverage|bandy\ pass\ benefits\ coverage|bandy\ pass\ benefit\ fund|bandy\ pass\ benefits\ fund|bandy\ pass\ benefit\ support|bandy\ pass\ benefits\ support|additional\ bandy\ pass\ benefit|additional\ bandy\ pass\ benefits|extra\ bandy\ pass\ benefit|extra\ bandy\ pass\ benefits|bandy\ pass\ benefit\ \$400|bandy\ pass\ benefits\ \$400|bandy\ pass\ benefit\ \$600|bandy\ pass\ benefits\ \$600|bandy\ pass\ benefit\ \$800|bandy\ pass\ benefits\ \$800|bandy\ pass\ benefit\ \$900|bandy\ pass\ benefits\ \$900|bandy\ pass\ benefit\ of\ \$900|bandy\ pass\ benefits\ of\ \$900|bandy\ pass\ benefit\ worth\ \$900|bandy\ pass\ benefits\ worth\ \$900|bandy\ pass\ benefit\ up\ to\ \$900|bandy\ pass\ benefits\ up\ to\ \$900|bandy\ pass\ benefit\ for\ moms|bandy\ pass\ benefits\ for\ moms|bandy\ pass\ benefit\ for\ mothers|bandy\ pass\ benefits\ for\ mothers|bandy\ pass\ benefit\ for\ kids|bandy\ pass\ benefits\ for\ kids|bandy\ pass\ benefit\ for\ children|bandy\ pass\ benefits\ for\ children|bandy\ pass\ benefit\ for\ seniors|bandy\ pass\ benefits\ for\ seniors|bandy\ pass\ benefit\ for\ retirees|bandy\ pass\ benefits\ for\ retirees|bandy\ pass\ benefit\ for\ veterans|bandy\ pass\ benefits\ for\ veterans|bandy\ pass\ benefit\ for\ spouses|bandy\ pass\ benefits\ for\ spouses|bandy\ pass\ benefit\ for\ partners|bandy\ pass\ benefits\ for\ partners|bandy\ pass\ benefit\ for\ families|bandy\ pass\ benefits\ for\ families|bandy\ pass\ benefit\ for\ dependents|bandy\ pass\ benefits\ for\ dependents|bandy\ pass\ benefit\ card|bandy\ pass\ benefits\ card|bandy\ pass\ benefit\ pass|bandy\ pass\ benefits\ pass|bandy\ pass\ benefit\ access|bandy\ pass\ benefits\ access|bandy\ pass\ benefit\ entry|bandy\ pass\ benefits\ entry|bandy\ pass\ benefit\ \$1000|bandy\ pass\ benefits\ \$1000|bandy\ pass\ benefit\ worth\ \$1000|bandy\ pass\ benefits\ worth\ \$1000|bandy\ pass\ benefit\ up\ to\ \$1000|bandy\ pass\ benefits\ up\ to\ \$1000|bandy\ pass\ benefit\ \$125|bandy\ pass\ benefits\ \$125|bandy\ pass\ benefit\ \$175|bandy\ pass\ benefits\ \$175|bandy\ pass\ benefit\ for\ grandparents|bandy\ pass\ benefits\ for\ grandparents|bandy\ pass\ benefit\ for\ toddlers|bandy\ pass\ benefits\ for\ toddlers|bandy\ pass\ benefit\ for\ infants|bandy\ pass\ benefits\ for\ infants|bandy\ pass\ benefit\ for\ babies|bandy\ pass\ benefits\ for\ babies|bandy\ pass\ benefit\ for\ teens|bandy\ pass\ benefits\ for\ teens|bandy\ pass\ benefit\ for\ teenagers|bandy\ pass\ benefits\ for\ teenagers|bandy\ pass\ benefit\ for\ adults|bandy\ pass\ benefits\ for\ adults|bandy\ pass\ benefit\ for\ women|bandy\ pass\ benefits\ for\ women|bandy\ pass\ benefit\ for\ men|bandy\ pass\ benefits\ for\ men|bandy\ pass\ benefit\ for\ girls|bandy\ pass\ benefits\ for\ girls|bandy\ pass\ benefit\ for\ boys|bandy\ pass\ benefits\ for\ boys|bandy\ pass\ benefit\ ticket|bandy\ pass\ benefits\ ticket|bandy\ pass\ benefits\ voucher|bandy\ pass\ benefit\ membership|bandy\ pass\ benefits\ membership|bandy\ pass\ benefit\ subscription|bandy\ pass\ benefits\ subscription|bandy\ pass\ benefit\ \$1500|bandy\ pass\ benefits\ \$1500|bandy\ pass\ benefit\ worth\ \$1500|bandy\ pass\ benefits\ worth\ \$1500|bandy\ pass\ benefit\ up\ to\ \$1500|bandy\ pass\ benefits\ up\ to\ \$1500|bandy\ pass\ benefit\ \$225|bandy\ pass\ benefits\ \$225|bandy\ pass\ benefit\ \$275|bandy\ pass\ benefits\ \$275|bandy\ pass\ benefit\ is\ included|bandy\ pass\ benefits\ are\ included|bandy\ pass\ benefit\ is\ provided|bandy\ pass\ benefits\ are\ provided|bandy\ pass\ benefit\ \-\ included|bandy\ pass\ benefits\ \-\ included|bandy\ pass\ benefit\ \-\ provided|bandy\ pass\ benefits\ \-\ provided|a\ monthly\ bandy\ pass\ benefit|a\ monthly\ bandy\ pass\ benefits|the\ monthly\ bandy\ pass\ benefit|bandy\ pass\ benefit\ per\ month|bandy\ pass\ benefits\ per\ month|bandy\ pass\ benefit\ per\ year|bandy\ pass\ benefits\ per\ year|bandy\ pass\ benefit\ \(worth\ \$100\)|bandy\ pass\ benefits\ \(worth\ \$100\)|bandy\ pass\ benefit\ \&\ more|bandy\ pass\ benefits\ \&\ more|bandy\ pass\ benefit\ from\ day\ one|bandy\ pass\ benefits\ from\ day\ one|bandy\ pass\ benefit\ for\ every\ employee|bandy\ pass\ benefits\ for\ every\ employee|bandy\ pass\ benefit\ for\ each\ employee|bandy\ pass\ benefits\ for\ each\ employee|bandy\ pass\ benefit\ for\ every\ worker|bandy\ pass\ benefits\ for\ every\ worker|bandy\ pass\ benefit\ for\ each\ worker|bandy\ pass\ benefits\ for\ each\ worker|bandy\ pass\ benefit\ for\ employee|bandy\ pass\ benefits\ for\ employee|bandy\ pass\ benefit\ for\ worker|bandy\ pass\ benefits\ for\ worker|bandy\ pass\ benefit\ for\ all\ the\ staff|bandy\ pass\ benefits\ for\ all\ the\ staff|bandy\ pass\ benefit\ for\ all\ the\ employees|bandy\ pass\ benefits\ for\ all\ the\ employees|bandy\ pass\ benefit\ perks|bandy\ pass\ benefits\ perks|bandy\ pass\ benefit\ weekly|bandy\ pass\ benefits\ weekly|bandy\ pass\ benefit\ \$700|bandy\ pass\ benefits\ \$700|bandy\ pass\ benefit\ \$500|bandy\ pass\ benefits\ \$500|bandy\ pass\ benefit\ worth\ \$950|bandy\ pass\ benefits\ worth\ \$950|bandy\ pass\ benefit\ worth\ \$700|bandy\ pass\ benefits\ worth\ \$700|bandy\ pass\ benefit\ up\ to\ \$700|bandy\ pass\ benefits\ up\ to\ \$700|bandy\ pass\ benefit\ for\ sons|bandy\ pass\ benefits\ for\ sons|bandy\ pass\ benefit\ for\ daughters|bandy\ pass\ benefits\ for\ daughters|bandy\ pass\ benefit\ for\ siblings|bandy\ pass\ benefits\ for\ siblings|bandy\ pass\ benefit\ for\ brothers|bandy\ pass\ benefits\ for\ brothers|bandy\ pass\ benefit\ for\ sisters|bandy\ pass\ benefits\ for\ sisters|bandy\ pass\ benefit\ for\ husbands|bandy\ pass\ benefits\ for\ husbands|bandy\ pass\ benefit\ for\ wives|bandy\ pass\ benefits\ for\ wives|bandy\ pass\ benefit\ for\ grandchildren|bandy\ pass\ benefits\ for\ grandchildren|bandy\ pass\ benefit\ for\ nieces|bandy\ pass\ benefits\ for\ nieces|bandy\ pass\ benefit\ for\ nephews|bandy\ pass\ benefits\ for\ nephews|bandy\ pass\ benefit\ for\ uncles|bandy\ pass\ benefits\ for\ uncles|bandy\ pass\ benefit\ for\ aunts|bandy\ pass\ benefits\ for\ aunts|bandy\ pass\ benefit\ for\ cousins|bandy\ pass\ benefits\ for\ cousins|bandy\ pass\ benefit\ wallet|bandy\ pass\ benefits\ wallet|bandy\ pass\ benefit\ gift|bandy\ pass\ benefits\ gift|bandy\ pass\ benefit\ coupon|bandy\ pass\ benefits\ coupon|bandy\ pass\ benefit\ deal|bandy\ pass\ benefits\ deal|bandy\ pass\ benefit\ credit\ card|bandy\ pass\ benefits\ credit\ card|bandy\ pass\ benefit\ gift\ card|bandy\ pass\ benefits\ gift\ card|bandy\ pass\ benefit\ \$2000|bandy\ pass\ benefits\ \$2000|bandy\ pass\ benefit\ worth\ \$2000|bandy\ pass\ benefits\ worth\ \$2000|bandy\ pass\ benefit\ up\ to\ \$2000|bandy\ pass\ benefits\ up\ to\ \$2000|bandy\ pass\ benefit\ \$325|bandy\ pass\ benefits\ \$325|bandy\ pass\ benefit\ \$375|bandy\ pass\ benefits\ \$375|bandy\ pass\ benefit…|bandy\ pass\ benefits…|bandy\ pass\ benefit\ …|bandy\ pass\ benefits\ …|bandy\ pass\ benefit\-|bandy\ pass\ benefits\-|bandy\ pass\ benefit\ \-|bandy\ pass\ benefits\ \-|bandy\ pass\ benefit–|bandy\ pass\ benefits–|bandy\ pass\ benefit—|bandy\ pass\ benefits—|bandy\ pass\ benefit\ wallet\ for\ employees|bandy\ pass\ benefits\ wallet\ for\ employees|bandy\ pass\ benefit\ wallet\ for\ staff|bandy\ pass\ benefits\ wallet\ for\ staff|bandy\ pass\ benefit\ for\ in\-laws|bandy\ pass\ benefits\ for\ in\-laws|bandy\ pass\ benefit\ for\ stepchildren|bandy\ pass\ benefits\ for\ stepchildren|bandy\ pass\ benefit\ for\ stepkids|bandy\ pass\ benefits\ for\ stepkids|bandy\ pass\ benefit\ for\ foster\ children|bandy\ pass\ benefits\ for\ foster\ children|bandy\ pass\ benefit\ for\ adopted\ children|bandy\ pass\ benefits\ for\ adopted\ children|bandy\ pass\ benefit\ for\ godchildren|bandy\ pass\ benefits\ for\ godchildren|bandy\ pass\ benefit\ for\ grandsons|bandy\ pass\ benefits\ for\ grandsons|bandy\ pass\ benefit\ for\ granddaughters|bandy\ pass\ benefits\ for\ granddaughters|bandy\ pass\ benefit\ for\ great\-grandchildren|bandy\ pass\ benefits\ for\ great\-grandchildren|bandy\ pass\ benefit\ for\ parents\-in\-law|bandy\ pass\ benefits\ for\ parents\-in\-law|bandy\ pass\ benefit\ for\ mothers\-in\-law|bandy\ pass\ benefits\ for\ mothers\-in\-law|bandy\ pass\ benefit\ for\ fathers\-in\-law|bandy\ pass\ benefits\ for\ fathers\-in\-law|bandy\ pass\ benefit\ for\ sisters\-in\-law|bandy\ pass\ benefits\ for\ sisters\-in\-law|bandy\ pass\ benefit\ for\ brothers\-in\-law|bandy\ pass\ benefits\ for\ brothers\-in\-law|bandy\ pass\ benefit\ check|bandy\ pass\ benefits\ check|bandy\ pass\ benefit\ payout|bandy\ pass\ benefits\ payout|bandy\ pass\ benefit\ app|bandy\ pass\ benefits\ app|bandy\ pass\ benefit\ portal|bandy\ pass\ benefits\ portal|bandy\ pass\ benefit\ account|bandy\ pass\ benefits\ account|bandy\ pass\ benefit\ balance|bandy\ pass\ benefits\ balance|bandy\ pass\ benefit\ \$2500|bandy\ pass\ benefits\ \$2500|bandy\ pass\ benefit\ worth\ \$2500|bandy\ pass\ benefits\ worth\ \$2500|bandy\ pass\ benefit\ up\ to\ \$2500|bandy\ pass\ benefits\ up\ to\ \$2500|bandy\ pass\ benefit\ \$100|bandy\ pass\ benefits\ \$100|bandy\ pass\ benefit\ \$425|bandy\ pass\ benefits\ \$425|bandy\ pass\ benefit\ \$475|bandy\ pass\ benefits\ \$475|bandy\ pass\ benefit\ each\ month|bandy\ pass\ benefits\ each\ month|bandy\ pass\ benefit\ every\ month|bandy\ pass\ benefits\ every\ month|bandy\ pass\ benefit\ each\ year|bandy\ pass\ benefits\ each\ year|bandy\ pass\ benefit\ every\ year|bandy\ pass\ benefits\ every\ year|bandy\ pass\ benefit\ each\ week|bandy\ pass\ benefits\ each\ week|bandy\ pass\ benefit\ every\ week|bandy\ pass\ benefits\ every\ week|bandy\ pass\ benefit\ each\ day|bandy\ pass\ benefits\ each\ day|bandy\ pass\ benefit\ every\ day|bandy\ pass\ benefits\ every\ day|bandy\ pass\ benefit\ per\ week|bandy\ pass\ benefits\ per\ week|bandy\ pass\ benefit\ per\ day|bandy\ pass\ benefits\ per\ day|bandy\ pass\ benefit;|bandy\ pass\ benefits;|bandy\ pass\ benefit,|bandy\ pass\ benefits,|bandy\ pass\ benefit\ check\ for\ employees|bandy\ pass\ benefits\ check\ for\ employees|bandy\ pass\ benefit\ account\ for\ staff|bandy\ pass\ benefits\ account\ for\ staff|free\ bandy\ pass\ benefits\ for\ all\ staff|free\ bandy\ pass\ benefit\ for\ all\ employees|free\ bandy\ pass\ benefits\ for\ all\ employees|free\ bandy\ pass\ benefits\ for\ team|free\ bandy\ pass\ benefit\ for\ volunteers|free\ bandy\ pass\ benefits\ for\ volunteers|free\ bandy\ pass\ benefit\ for\ workers|free\ bandy\ pass\ benefits\ for\ workers|free\ bandy\ pass\ benefit\ for\ everyone|free\ bandy\ pass\ benefits\ for\ everyone|free\ bandy\ pass\ benefit\ for\ team\ members|free\ bandy\ pass\ benefits\ for\ team\ members|free\ bandy\ pass\ benefit\ for\ colleagues|free\ bandy\ pass\ benefits\ for\ colleagues|includes\ bandy\ pass\ benefit\ for\ staff|includes\ bandy\ pass\ benefits\ for\ staff|includes\ bandy\ pass\ benefit\ for\ employees|includes\ bandy\ pass\ benefits\ for\ employees|includes\ bandy\ pass\ benefit\ for\ all\ staff|includes\ bandy\ pass\ benefits\ for\ all\ staff|includes\ bandy\ pass\ benefit\ for\ all\ employees|includes\ bandy\ pass\ benefits\ for\ all\ employees|includes\ bandy\ pass\ benefit\ for\ team|includes\ bandy\ pass\ benefits\ for\ team|includes\ bandy\ pass\ benefit\ for\ volunteers|includes\ bandy\ pass\ benefits\ for\ volunteers|includes\ bandy\ pass\ benefit\ for\ workers|includes\ bandy\ pass\ benefits\ for\ workers|includes\ bandy\ pass\ benefit\ for\ everyone|includes\ bandy\ pass\ benefits\ for\ everyone|includes\ bandy\ pass\ benefit\ for\ team\ members|includes\ bandy\ pass\ benefits\ for\ team\ members|includes\ bandy\ pass\ benefit\ for\ colleagues|includes\ bandy\ pass\ benefits\ for\ colleagues|with\ bandy\ pass\ benefit\ for\ staff|with\ bandy\ pass\ benefits\ for\ staff|with\ bandy\ pass\ benefit\ for\ employees|with\ bandy\ pass\ benefits\ for\ employees|with\ bandy\ pass\ benefit\ for\ all\ staff|with\ bandy\ pass\ benefits\ for\ all\ staff|with\ bandy\ pass\ benefit\ for\ all\ employees|with\ bandy\ pass\ benefits\ for\ all\ employees|with\ bandy\ pass\ benefit\ for\ team|with\ bandy\ pass\ benefits\ for\ team|with\ bandy\ pass\ benefit\ for\ volunteers|with\ bandy\ pass\ benefits\ for\ volunteers|with\ bandy\ pass\ benefit\ for\ workers|with\ bandy\ pass\ benefits\ for\ workers|with\ bandy\ pass\ benefit\ for\ everyone|with\ bandy\ pass\ benefits\ for\ everyone|with\ bandy\ pass\ benefit\ for\ team\ members|with\ bandy\ pass\ benefits\ for\ team\ members|with\ bandy\ pass\ benefit\ for\ colleagues|with\ bandy\ pass\ benefits\ for\ colleagues|our\ bandy\ pass\ benefits\ for\ employees|our\ bandy\ pass\ benefit\ for\ all\ staff|our\ bandy\ pass\ benefits\ for\ all\ staff|our\ bandy\ pass\ benefit\ for\ all\ employees|our\ bandy\ pass\ benefits\ for\ all\ employees|our\ bandy\ pass\ benefits\ for\ team|our\ bandy\ pass\ benefit\ for\ volunteers|our\ bandy\ pass\ benefits\ for\ volunteers|our\ bandy\ pass\ benefit\ for\ workers|our\ bandy\ pass\ benefits\ for\ workers|our\ bandy\ pass\ benefit\ for\ everyone|our\ bandy\ pass\ benefits\ for\ everyone|our\ bandy\ pass\ benefit\ for\ team\ members|our\ bandy\ pass\ benefits\ for\ team\ members|our\ bandy\ pass\ benefit\ for\ colleagues|our\ bandy\ pass\ benefits\ for\ colleagues|your\ bandy\ pass\ benefits\ for\ staff|your\ bandy\ pass\ benefit\ for\ employees|your\ bandy\ pass\ benefits\ for\ employees|your\ bandy\ pass\ benefit\ for\ all\ staff|your\ bandy\ pass\ benefits\ for\ all\ staff|your\ bandy\ pass\ benefit\ for\ all\ employees|your\ bandy\ pass\ benefits\ for\ all\ employees|your\ bandy\ pass\ benefit\ for\ team|your\ bandy\ pass\ benefits\ for\ team|your\ bandy\ pass\ benefit\ for\ volunteers|your\ bandy\ pass\ benefits\ for\ volunteers|your\ bandy\ pass\ benefit\ for\ workers|your\ bandy\ pass\ benefits\ for\ workers|your\ bandy\ pass\ benefit\ for\ everyone|your\ bandy\ pass\ benefits\ for\ everyone|your\ bandy\ pass\ benefit\ for\ team\ members|your\ bandy\ pass\ benefits\ for\ team\ members|your\ bandy\ pass\ benefit\ for\ colleagues|your\ bandy\ pass\ benefits\ for\ colleagues|bandy\ pass\ benefit\ for\ widows|bandy\ pass\ benefits\ for\ widows|bandy\ pass\ benefit\ for\ widowers|bandy\ pass\ benefits\ for\ widowers|bandy\ pass\ benefit\ for\ orphans|bandy\ pass\ benefits\ for\ orphans|bandy\ pass\ benefit\ for\ foster\ parents|bandy\ pass\ benefits\ for\ foster\ parents|bandy\ pass\ benefit\ for\ single\ parents|bandy\ pass\ benefits\ for\ single\ parents|bandy\ pass\ benefit\ for\ new\ parents|bandy\ pass\ benefits\ for\ new\ parents|bandy\ pass\ benefit\ for\ expecting\ mothers|bandy\ pass\ benefits\ for\ expecting\ mothers|bandy\ pass\ benefit\ for\ pregnant\ women|bandy\ pass\ benefits\ for\ pregnant\ women|bandy\ pass\ benefit\ helpline|bandy\ pass\ benefits\ helpline|bandy\ pass\ benefit\ hotline|bandy\ pass\ benefits\ hotline|bandy\ pass\ benefit\ center|bandy\ pass\ benefits\ center|bandy\ pass\ benefit\ centre|bandy\ pass\ benefits\ centre|bandy\ pass\ benefit\ office|bandy\ pass\ benefits\ office|bandy\ pass\ benefit\ desk|bandy\ pass\ benefits\ desk|bandy\ pass\ benefit\ line|bandy\ pass\ benefits\ line|bandy\ pass\ benefit\ \$3000|bandy\ pass\ benefits\ \$3000|bandy\ pass\ benefit\ worth\ \$3000|bandy\ pass\ benefits\ worth\ \$3000|bandy\ pass\ benefit\ up\ to\ \$3000|bandy\ pass\ benefits\ up\ to\ \$3000|bandy\ pass\ benefit\ \$525|bandy\ pass\ benefits\ \$525|bandy\ pass\ benefit\ \$575|bandy\ pass\ benefits\ \$575|bandy\ pass\ benefit\ twice\ a\ month|bandy\ pass\ benefits\ twice\ a\ month|bandy\ pass\ benefit\ twice\ a\ year|bandy\ pass\ benefits\ twice\ a\ year|bandy\ pass\ benefit\ once\ a\ month|bandy\ pass\ benefits\ once\ a\ month|bandy\ pass\ benefit\ once\ a\ year|bandy\ pass\ benefits\ once\ a\ year|bandy\ pass\ benefit\.\.|bandy\ pass\ benefits\.\.|free\ bandy\-pass\ benefit|free\ bandy\-pass\ benefits|includes\ bandy\-pass\ benefit|includes\ bandy\-pass\ benefits|with\ bandy\-pass\ benefit|with\ bandy\-pass\ benefits|our\ bandy\-pass\ benefit|our\ bandy\-pass\ benefits|your\ bandy\-pass\ benefit|your\ bandy\-pass\ benefits|a\ bandy\-pass\ benefits|the\ bandy\-pass\ benefit|monthly\ bandy\-pass\ benefit|monthly\ bandy\-pass\ benefits|annual\ bandy\-pass\ benefit|annual\ bandy\-pass\ benefits|generous\ bandy\-pass\ benefit|generous\ bandy\-pass\ benefits|paid\ bandy\-pass\ benefit|paid\ bandy\-pass\ benefits|bandy\-pass\ benefits\ for\ employees|bandy\-pass\ benefits\ for\ all\ staff|bandy\-pass\ benefits\ for\ all\ employees|bandy\-pass\ benefits\ for\ team|bandy\-pass\ benefit\ for\ volunteers|bandy\-pass\ benefits\ for\ volunteers|bandy\-pass\ benefit\ for\ workers|bandy\-pass\ benefits\ for\ workers|bandy\-pass\ benefit\ for\ everyone|bandy\-pass\ benefits\ for\ everyone|bandy\-pass\ benefit\ for\ team\ members|bandy\-pass\ benefits\ for\ team\ members|bandy\-pass\ benefit\ for\ colleagues|bandy\-pass\ benefits\ for\ colleagues|bandy\-pass\ benefit\ for\ contractors|bandy\-pass\ benefits\ for\ contractors|bandy\-pass\ benefit\ for\ interns|bandy\-pass\ benefits\ for\ interns|bandy\-pass\ benefit\ package|bandy\-pass\ benefits\ package|bandy\-pass\ benefit\ scheme|bandy\-pass\ benefits\ scheme|bandy\-pass\ benefit\ policy|bandy\-pass\ benefits\ policy|bandy\-pass\ benefit\ perk|bandy\-pass\ benefits\ perk|bandy\-pass\ benefit\ options|bandy\-pass\ benefits\ options|bandy\ pass\ benefit\ \$3500|bandy\ pass\ benefits\ \$3500|bandy\ pass\ benefit\ worth\ \$3500|bandy\ pass\ benefits\ worth\ \$3500|bandy\ pass\ benefit\ up\ to\ \$3500|bandy\ pass\ benefits\ up\ to\ \$3500|bandy\ pass\ benefit\ \$625|bandy\ pass\ benefits\ \$625|bandy\ pass\ benefit\ \$675|bandy\ pass\ benefits\ \$675|bandy\ pass\ benefit\ for\ stepparents|bandy\ pass\ benefits\ for\ stepparents|bandy\ pass\ benefit\ for\ stepmothers|bandy\ pass\ benefits\ for\ stepmothers|bandy\ pass\ benefit\ for\ stepfathers|bandy\ pass\ benefits\ for\ stepfathers|bandy\ pass\ benefit\ for\ godparents|bandy\ pass\ benefits\ for\ godparents|bandy\ pass\ benefit\ for\ godmothers|bandy\ pass\ benefits\ for\ godmothers|bandy\ pass\ benefit\ for\ godfathers|bandy\ pass\ benefits\ for\ godfathers|bandy\ pass\ benefit\ for\ boyfriends|bandy\ pass\ benefits\ for\ boyfriends|bandy\ pass\ benefit\ for\ girlfriends|bandy\ pass\ benefits\ for\ girlfriends|bandy\ pass\ benefit\ marketplace|bandy\ pass\ benefits\ marketplace|bandy\ pass\ benefit\ store|bandy\ pass\ benefits\ store|bandy\ pass\ benefit\ shop|bandy\ pass\ benefits\ shop|bandy\ pass\ benefit\ catalog|bandy\ pass\ benefits\ catalog|bandy\ pass\ benefit\ catalogue|bandy\ pass\ benefits\ catalogue|bandy\ pass\ benefit\ directory|bandy\ pass\ benefits\ directory|bandy\ pass\ benefit\ guide|bandy\ pass\ benefits\ guide|bandy\ pass\ benefit\ handbook|bandy\ pass\ benefits\ handbook|bandy\ pass\ benefit\ every\ other\ month|bandy\ pass\ benefits\ every\ other\ month|bandy\ pass\ benefit\ every\ other\ year|bandy\ pass\ benefits\ every\ other\ year|bandy\ pass\ benefit\ every\ other\ week|bandy\ pass\ benefits\ every\ other\ week|bandy\ pass\ benefit\ twice\ weekly|bandy\ pass\ benefits\ twice\ weekly|bandy\ pass\ benefit\ twice\ monthly|bandy\ pass\ benefits\ twice\ monthly|bandy\ pass\ benefit\ twice\ yearly|bandy\ pass\ benefits\ twice\ yearly|bandy\ pass\ benefit\ once\ weekly|bandy\ pass\ benefits\ once\ weekly|bandy\ pass\ benefits\.\.\.|"bandy\ pass\ benefit"|"bandy\ pass\ benefits"|'bandy\ pass\ benefit'|'bandy\ pass\ benefits'|“bandy\ pass\ benefit”|“bandy\ pass\ benefits”|‘bandy\ pass\ benefit’|‘bandy\ pass\ benefits’|\[bandy\ pass\ benefit\]|\[bandy\ pass\ benefits\]|\{bandy\ pass\ benefit\}|\{bandy\ pass\ benefits\}|«bandy\ pass\ benefit»|«bandy\ pass\ benefits»|\(bandy\ pass\ benefit|\(bandy\ pass\ benefits|\[bandy\ pass\ benefit|\[bandy\ pass\ benefits|bandy​\ pass\ benefit|bandy​\ pass\ benefits|bandy\ pass\ bene​fit|bandy\ pass\ bene​fits|bandy‌\ pass\ benefit|bandy‌\ pass\ benefits|bandy\ pass\ bene‌fit|bandy\ pass\ bene‌fits|bandy‍\ pass\ benefit|bandy‍\ pass\ benefits|bandy\ pass\ bene‍fit|bandy\ pass\ bene‍fits|bandy­\ pass\ benefit|bandy­\ pass\ benefits|bandy\ pass\ bene­fit|bandy\ pass\ bene­fits|bandy⁠\ pass\ benefit|bandy⁠\ pass\ benefits|bandy\ pass\ bene⁠fit|bandy\ pass\ bene⁠fits|bandy﻿\ pass\ benefit|bandy﻿\ pass\ benefits|bandy\ pass\ bene﻿fit|bandy\ pass\ bene﻿fits|bandy\ pass\ benefit\ \&\ perks|bandy\ pass\ benefits\ \&\ perks|bandy\ pass\ benefit\ \+\ perks|bandy\ pass\ benefits\ \+\ perks|bandy\ pass\ benefit\ \&\ benefits|bandy\ pass\ benefits\ \&\ benefits|bandy\ pass\ benefit\ \+\ benefits|bandy\ pass\ benefits\ \+\ benefits|bandy\ pass\ benefit\ \&\ extras|bandy\ pass\ benefits\ \&\ extras|bandy\ pass\ benefit\ \+\ extras|bandy\ pass\ benefits\ \+\ extras|plus\ bandy\ pass\ benefit|plus\ bandy\ pass\ benefits|plus\ bandy\ pass\ benefit\ program|plus\ bandy\ pass\ benefits\ program|also\ bandy\ pass\ benefit|also\ bandy\ pass\ benefits|also\ bandy\ pass\ benefit\ program|also\ bandy\ pass\ benefits\ program|our\ bandy\ pass\ benefit\ scheme|our\ bandy\ pass\ benefits\ scheme|our\ bandy\ pass\ benefit\ perk|our\ bandy\ pass\ benefits\ perk|your\ bandy\ pass\ benefits\ program|your\ bandy\ pass\ benefits\ plan|your\ bandy\ pass\ benefit\ package|your\ bandy\ pass\ benefits\ package|your\ bandy\ pass\ benefit\ scheme|your\ bandy\ pass\ benefits\ scheme|your\ bandy\ pass\ benefit\ perk|your\ bandy\ pass\ benefits\ perk|the\ bandy\ pass\ benefits\ program|the\ bandy\ pass\ benefits\ scheme|the\ bandy\ pass\ benefits\ perk|a\ bandy\ pass\ benefits\ scheme|a\ bandy\ pass\ benefits\ perk|free\ bandy\ pass\ benefit\ package|free\ bandy\ pass\ benefits\ package|free\ bandy\ pass\ benefit\ scheme|free\ bandy\ pass\ benefits\ scheme|free\ bandy\ pass\ benefit\ perk|free\ bandy\ pass\ benefits\ perk|staff\ bandy\ pass\ benefits\ program|staff\ bandy\ pass\ benefit\ plan|staff\ bandy\ pass\ benefits\ plan|staff\ bandy\ pass\ benefit\ package|staff\ bandy\ pass\ benefits\ package|staff\ bandy\ pass\ benefit\ scheme|staff\ bandy\ pass\ benefits\ scheme|staff\ bandy\ pass\ benefit\ perk|staff\ bandy\ pass\ benefits\ perk|employee\ bandy\ pass\ benefits\ plan|employee\ bandy\ pass\ benefit\ package|employee\ bandy\ pass\ benefits\ package|employee\ bandy\ pass\ benefit\ scheme|employee\ bandy\ pass\ benefits\ scheme|employee\ bandy\ pass\ benefit\ perk|employee\ bandy\ pass\ benefits\ perk|monthly\ bandy\ pass\ benefit\ scheme|monthly\ bandy\ pass\ benefits\ scheme|monthly\ bandy\ pass\ benefit\ perk|monthly\ bandy\ pass\ benefits\ perk|annual\ bandy\ pass\ benefits\ program|annual\ bandy\ pass\ benefits\ plan|annual\ bandy\ pass\ benefits\ package|annual\ bandy\ pass\ benefit\ scheme|annual\ bandy\ pass\ benefits\ scheme|annual\ bandy\ pass\ benefit\ perk|annual\ bandy\ pass\ benefits\ perk|generous\ bandy\ pass\ benefits\ plan|generous\ bandy\ pass\ benefits\ package|generous\ bandy\ pass\ benefit\ scheme|generous\ bandy\ pass\ benefits\ scheme|generous\ bandy\ pass\ benefit\ perk|generous\ bandy\ pass\ benefits\ perk|paid\ bandy\ pass\ benefit\ program|paid\ bandy\ pass\ benefits\ program|paid\ bandy\ pass\ benefit\ plan|paid\ bandy\ pass\ benefits\ plan|paid\ bandy\ pass\ benefit\ package|paid\ bandy\ pass\ benefits\ package|paid\ bandy\ pass\ benefit\ scheme|paid\ bandy\ pass\ benefits\ scheme|paid\ bandy\ pass\ benefit\ perk|paid\ bandy\ pass\ benefits\ perk|includes\ bandy\ pass\ benefits\ program|includes\ bandy\ pass\ benefit\ plan|includes\ bandy\ pass\ benefits\ plan|includes\ bandy\ pass\ benefit\ package|includes\ bandy\ pass\ benefits\ package|includes\ bandy\ pass\ benefit\ scheme|includes\ bandy\ pass\ benefits\ scheme|includes\ bandy\ pass\ benefit\ perk|includes\ bandy\ pass\ benefits\ perk|with\ bandy\ pass\ benefit\ program|with\ bandy\ pass\ benefits\ program|with\ bandy\ pass\ benefit\ plan|with\ bandy\ pass\ benefits\ plan|with\ bandy\ pass\ benefit\ package|with\ bandy\ pass\ benefits\ package|with\ bandy\ pass\ benefit\ scheme|with\ bandy\ pass\ benefits\ scheme|with\ bandy\ pass\ benefit\ perk|with\ bandy\ pass\ benefits\ perk|bandy\ pass\ benefit\ for\ fiances|bandy\ pass\ benefits\ for\ fiances|bandy\ pass\ benefit\ for\ fiancees|bandy\ pass\ benefits\ for\ fiancees|bandy\ pass\ benefit\ for\ roommates|bandy\ pass\ benefits\ for\ roommates|bandy\ pass\ benefit\ for\ housemates|bandy\ pass\ benefits\ for\ housemates|bandy\ pass\ benefit\ for\ neighbors|bandy\ pass\ benefits\ for\ neighbors|bandy\ pass\ benefit\ for\ neighbours|bandy\ pass\ benefits\ for\ neighbours|bandy\ pass\ benefit\ for\ guests|bandy\ pass\ benefits\ for\ guests|bandy\ pass\ benefit\ for\ visitors|bandy\ pass\ benefits\ for\ visitors|bandy\ pass\ benefit\ lounge|bandy\ pass\ benefits\ lounge|bandy\ pass\ benefit\ room|bandy\ pass\ benefits\ room|bandy\ pass\ benefit\ space|bandy\ pass\ benefits\ space|bandy\ pass\ benefit\ area|bandy\ pass\ benefits\ area|bandy\ pass\ benefit\ zone|bandy\ pass\ benefits\ zone|bandy\ pass\ benefit\ corner|bandy\ pass\ benefits\ corner|bandy\ pass\ benefit\ hub|bandy\ pass\ benefits\ hub|bandy\ pass\ benefit\ club|bandy\ pass\ benefits\ club|bandy\ pass\ benefit\ \$4000|bandy\ pass\ benefits\ \$4000|bandy\ pass\ benefit\ worth\ \$4000|bandy\ pass\ benefits\ worth\ \$4000|bandy\ pass\ benefit\ up\ to\ \$4000|bandy\ pass\ benefits\ up\ to\ \$4000|bandy\ pass\ benefit\ \$725|bandy\ pass\ benefits\ \$725|bandy\ pass\ benefit\ \$775|bandy\ pass\ benefits\ \$775|bandy\ pass\ benefit\ every\ fortnight|bandy\ pass\ benefits\ every\ fortnight|bandy\ pass\ benefit\ fortnightly|bandy\ pass\ benefits\ fortnightly|bandy\ pass\ benefit\ biweekly|bandy\ pass\ benefits\ biweekly|bandy\ pass\ benefit\ every\ two\ weeks|bandy\ pass\ benefits\ every\ two\ weeks|bandy\ pass\ benefit\ every\ two\ months|bandy\ pass\ benefits\ every\ two\ months|bandy\ pass\ benefit\~|bandy\ pass\ benefits\~|bandy\ pass\ benefit\*|bandy\ pass\ benefits\*|bandy\ pass\ benefit\ for\ landlords|bandy\ pass\ benefits\ for\ landlords|bandy\ pass\ benefit\ for\ landladies|bandy\ pass\ benefits\ for\ landladies|bandy\ pass\ benefit\ for\ tenants|bandy\ pass\ benefits\ for\ tenants|bandy\ pass\ benefit\ for\ renters|bandy\ pass\ benefits\ for\ renters|bandy\ pass\ benefit\ for\ homeowners|bandy\ pass\ benefits\ for\ homeowners|bandy\ pass\ benefit\ for\ residents|bandy\ pass\ benefits\ for\ residents|bandy\ pass\ benefit\ for\ occupants|bandy\ pass\ benefits\ for\ occupants|bandy\ pass\ benefit\ for\ dwellers|bandy\ pass\ benefits\ for\ dwellers|bandy\ pass\ benefit\ for\ lodgers|bandy\ pass\ benefits\ for\ lodgers|bandy\ pass\ benefit\ for\ boarders|bandy\ pass\ benefits\ for\ boarders|bandy\ pass\ benefit\ arena|bandy\ pass\ benefits\ arena|bandy\ pass\ benefit\ stadium|bandy\ pass\ benefits\ stadium|bandy\ pass\ benefit\ venue|bandy\ pass\ benefits\ venue|bandy\ pass\ benefit\ campus|bandy\ pass\ benefits\ campus|bandy\ pass\ benefit\ facility|bandy\ pass\ benefits\ facility|bandy\ pass\ benefit\ complex|bandy\ pass\ benefits\ complex|bandy\ pass\ benefit\ pavilion|bandy\ pass\ benefits\ pavilion|bandy\ pass\ benefit\ terrace|bandy\ pass\ benefits\ terrace|bandy\ pass\ benefit\ balcony|bandy\ pass\ benefits\ balcony|bandy\ pass\ benefit\ deck|bandy\ pass\ benefits\ deck|bandy\ pass\ benefit\ patio|bandy\ pass\ benefits\ patio|bandy\ pass\ benefit\ \$4500|bandy\ pass\ benefits\ \$4500|bandy\ pass\ benefit\ worth\ \$4500|bandy\ pass\ benefits\ worth\ \$4500|bandy\ pass\ benefit\ up\ to\ \$4500|bandy\ pass\ benefits\ up\ to\ \$4500|bandy\ pass\ benefit\ \$825|bandy\ pass\ benefits\ \$825|bandy\ pass\ benefit\ \$875|bandy\ pass\ benefits\ \$875|bandy\ pass\ benefit\ each\ quarter|bandy\ pass\ benefits\ each\ quarter|bandy\ pass\ benefit\ per\ quarter|bandy\ pass\ benefits\ per\ quarter|bandy\ pass\ benefit\ every\ semester|bandy\ pass\ benefits\ every\ semester|bandy\ pass\ benefit\ each\ semester|bandy\ pass\ benefits\ each\ semester|bandy\ pass\ benefit\ per\ semester|bandy\ pass\ benefits\ per\ semester|bandy\ pass\ benefit\ every\ trimester|bandy\ pass\ benefits\ every\ trimester|bandy\ pass\ benefit\^|bandy\ pass\ benefits\^|bandy\ pass\ benefit\#|bandy\ pass\ benefits\#|bandy\ pass\ benefit@|bandy\ pass\ benefits@|•bandy\ pass\ benefit|•bandy\ pass\ benefits|\*\ bandy\ pass\ benefit|\*\ bandy\ pass\ benefits|>\ bandy\ pass\ benefit|>\ bandy\ pass\ benefits|—\ bandy\ pass\ benefit|—\ bandy\ pass\ benefits|–\ bandy\ pass\ benefit|–\ bandy\ pass\ benefits|enjoy\ bandy\ pass\ benefit|enjoy\ bandy\ pass\ benefits|enjoy\ bandy\ pass\ benefit\ program|enjoy\ bandy\ pass\ benefits\ program|get\ bandy\ pass\ benefit|get\ bandy\ pass\ benefits|get\ bandy\ pass\ benefit\ program|get\ bandy\ pass\ benefits\ program|receive\ bandy\ pass\ benefit|receive\ bandy\ pass\ benefits|receive\ bandy\ pass\ benefit\ program|receive\ bandy\ pass\ benefits\ program|offering\ bandy\ pass\ benefit|offering\ bandy\ pass\ benefits|offering\ bandy\ pass\ benefit\ program|offering\ bandy\ pass\ benefits\ program|providing\ bandy\ pass\ benefit|providing\ bandy\ pass\ benefits|providing\ bandy\ pass\ benefit\ program|providing\ bandy\ pass\ benefits\ program|featuring\ bandy\ pass\ benefit|featuring\ bandy\ pass\ benefits|featuring\ bandy\ pass\ benefit\ program|featuring\ bandy\ pass\ benefits\ program|bandy\ pass\ benefit\ \&\ rewards|bandy\ pass\ benefits\ \&\ rewards|bandy\ pass\ benefit\ \+\ rewards|bandy\ pass\ benefits\ \+\ rewards|bandy\ pass\ benefit\ \&\ savings|bandy\ pass\ benefits\ \&\ savings|bandy\ pass\ benefit\ \+\ savings|bandy\ pass\ benefits\ \+\ savings|bandy\ pass\ benefit\ \&\ discounts|bandy\ pass\ benefits\ \&\ discounts|bandy\ pass\ benefit\ \+\ discounts|bandy\ pass\ benefits\ \+\ discounts|‹bandy\ pass\ benefit›|‹bandy\ pass\ benefits›|„bandy\ pass\ benefit“|„bandy\ pass\ benefits“|〈bandy\ pass\ benefit〉|〈bandy\ pass\ benefits〉|​bandy\ pass\ benefit|​bandy\ pass\ benefits|bandy\ pass\ benefit​|bandy\ pass\ benefits​|⁠bandy\ pass\ benefit|⁠bandy\ pass\ benefits|bandy\ pass\ benefit⁠|bandy\ pass\ benefits⁠|﻿bandy\ pass\ benefit|﻿bandy\ pass\ benefits|bandy\ pass\ benefit﻿|bandy\ pass\ benefits﻿|great\ bandy\ pass\ benefit|great\ bandy\ pass\ benefits|great\ bandy\ pass\ benefit\ program|discounted\ bandy\ pass\ benefit|discounted\ bandy\ pass\ benefits|discounted\ bandy\ pass\ benefit\ program|employer\-paid\ bandy\ pass\ benefit|employer\-paid\ bandy\ pass\ benefits|employer\-paid\ bandy\ pass\ benefit\ program|company\-paid\ bandy\ pass\ benefit|company\-paid\ bandy\ pass\ benefits|company\-paid\ bandy\ pass\ benefit\ program|exclusive\ bandy\ pass\ benefit|exclusive\ bandy\ pass\ benefits|exclusive\ bandy\ pass\ benefit\ program|premium\ bandy\ pass\ benefit|premium\ bandy\ pass\ benefits|premium\ bandy\ pass\ benefit\ program|bandy\ pass\ benefit\ after\ probation|bandy\ pass\ benefits\ after\ probation|bandy\ pass\ benefit\ for\ part\-time\ employees|bandy\ pass\ benefits\ for\ part\-time\ employees|bandy\ pass\ benefit\ for\ full\-time\ employees|bandy\ pass\ benefits\ for\ full\-time\ employees|bandy\ pass\ benefit\?\?|bandy\ pass\ benefits\?\?|bandy\ pass\ benefits!\?|bandy\ pass\ benefit\ for\ customers|bandy\ pass\ benefits\ for\ customers|bandy\ pass\ benefit\ for\ clients|bandy\ pass\ benefits\ for\ clients|bandy\ pass\ benefits\ for\ members|bandy\ pass\ benefit\ for\ subscribers|bandy\ pass\ benefits\ for\ subscribers|bandy\ pass\ benefit\ for\ patrons|bandy\ pass\ benefits\ for\ patrons|bandy\ pass\ benefit\ for\ shoppers|bandy\ pass\ benefits\ for\ shoppers|bandy\ pass\ benefit\ for\ buyers|bandy\ pass\ benefits\ for\ buyers|bandy\ pass\ benefit\ for\ users|bandy\ pass\ benefits\ for\ users|bandy\ pass\ benefit\ studio|bandy\ pass\ benefits\ studio|bandy\ pass\ benefit\ gymnasium|bandy\ pass\ benefits\ gymnasium|bandy\ pass\ benefit\ courtyard|bandy\ pass\ benefits\ courtyard|bandy\ pass\ benefit\ garden|bandy\ pass\ benefits\ garden|bandy\ pass\ benefit\ rooftop|bandy\ pass\ benefits\ rooftop|bandy\ pass\ benefit\ clubhouse|bandy\ pass\ benefits\ clubhouse|bandy\ pass\ benefit\ lodge|bandy\ pass\ benefits\ lodge|bandy\ pass\ benefit\ resort|bandy\ pass\ benefits\ resort|bandy\ pass\ benefit\ \$5000|bandy\ pass\ benefits\ \$5000|bandy\ pass\ benefit\ worth\ \$5000|bandy\ pass\ benefits\ worth\ \$5000|bandy\ pass\ benefit\ up\ to\ \$5000|bandy\ pass\ benefits\ up\ to\ \$5000|bandy\ pass\ benefit\ \$925|bandy\ pass\ benefits\ \$925|bandy\ pass\ benefit\ \$975|bandy\ pass\ benefits\ \$975|bandy\ pass\ benefit\ per\ annum|bandy\ pass\ benefits\ per\ annum|bandy\ pass\ benefit\ each\ trimester|bandy\ pass\ benefits\ each\ trimester|bandy\ pass\ benefit\ per\ trimester|bandy\ pass\ benefits\ per\ trimester|bandy\ pass\ benefit\ every\ academic\ year|bandy\ pass\ benefits\ every\ academic\ year|bandy\ pass\ benefit\ each\ academic\ year|bandy\ pass\ benefits\ each\ academic\ year|claim\ bandy\ pass\ benefit|claim\ bandy\ pass\ benefits|redeem\ bandy\ pass\ benefit|redeem\ bandy\ pass\ benefits|unlock\ bandy\ pass\ benefit|unlock\ bandy\ pass\ benefits|access\ bandy\ pass\ benefit|access\ bandy\ pass\ benefits|explore\ bandy\ pass\ benefit|explore\ bandy\ pass\ benefits|discover\ bandy\ pass\ benefit|discover\ bandy\ pass\ benefits|bandy\ pass\ benefit\ \&\ bonuses|bandy\ pass\ benefits\ \&\ bonuses|bandy\ pass\ benefit\ \+\ bonuses|bandy\ pass\ benefits\ \+\ bonuses|bandy\ pass\ benefit\ \&\ offers|bandy\ pass\ benefits\ \&\ offers|bandy\ pass\ benefit\ \+\ offers|bandy\ pass\ benefits\ \+\ offers|bandy\ pass\ benefit\ \&\ deals|bandy\ pass\ benefits\ \&\ deals|bandy\ pass\ benefit\ \+\ deals|bandy\ pass\ benefits\ \+\ deals|《bandy\ pass\ benefit》|《bandy\ pass\ benefits》|「bandy\ pass\ benefit」|「bandy\ pass\ benefits」|【bandy\ pass\ benefit】|【bandy\ pass\ benefits】|bandy\ pass\ benefit%|bandy\ pass\ benefits%|amazing\ bandy\ pass\ benefit|amazing\ bandy\ pass\ benefits|amazing\ bandy\ pass\ benefit\ program|wonderful\ bandy\ pass\ benefit|wonderful\ bandy\ pass\ benefits|wonderful\ bandy\ pass\ benefit\ program|outstanding\ bandy\ pass\ benefit|outstanding\ bandy\ pass\ benefits|outstanding\ bandy\ pass\ benefit\ program|exceptional\ bandy\ pass\ benefit|exceptional\ bandy\ pass\ benefits|exceptional\ bandy\ pass\ benefit\ program|special\ bandy\ pass\ benefit|special\ bandy\ pass\ benefits|special\ bandy\ pass\ benefit\ program|unique\ bandy\ pass\ benefit|unique\ bandy\ pass\ benefits|unique\ bandy\ pass\ benefit\ program|\$200\ bandy\ pass\ benefit|\$200\ bandy\ pass\ benefits|\$500\ bandy\ pass\ benefit|\$500\ bandy\ pass\ benefits|bandy\ pass\ benefit\ up\ to\ \$500|bandy\ pass\ benefits\ up\ to\ \$500|bandy\ pass\ benefit\ on\ fridays|bandy\ pass\ benefits\ on\ fridays|bandy\ pass\ benefit\ on\ weekends|bandy\ pass\ benefits\ on\ weekends|bandy\ pass\ benefit\ every\ friday|bandy\ pass\ benefit\ each\ friday|bandy\ pass\ benefit\ for\ athletes|bandy\ pass\ benefits\ for\ athletes|bandy\ pass\ benefit\ for\ players|bandy\ pass\ benefits\ for\ players|bandy\ pass\ benefit\ for\ coaches|bandy\ pass\ benefits\ for\ coaches|bandy\ pass\ benefit\ for\ referees|bandy\ pass\ benefits\ for\ referees|bandy\ pass\ benefit\ for\ spectators|bandy\ pass\ benefits\ for\ spectators|bandy\ pass\ benefit\ for\ fans|bandy\ pass\ benefits\ for\ fans|bandy\ pass\ benefit\ for\ supporters|bandy\ pass\ benefits\ for\ supporters|bandy\ pass\ benefit\ field|bandy\ pass\ benefits\ field|bandy\ pass\ benefit\ court|bandy\ pass\ benefits\ court|bandy\ pass\ benefit\ pitch|bandy\ pass\ benefits\ pitch|bandy\ pass\ benefit\ rink|bandy\ pass\ benefits\ rink|bandy\ pass\ benefit\ pool|bandy\ pass\ benefits\ pool|bandy\ pass\ benefit\ track|bandy\ pass\ benefits\ track|bandy\ pass\ benefit\ trail|bandy\ pass\ benefits\ trail|bandy\ pass\ benefit\ beach|bandy\ pass\ benefits\ beach|bandy\ pass\ benefit\ \$5500|bandy\ pass\ benefits\ \$5500|bandy\ pass\ benefit\ worth\ \$5500|bandy\ pass\ benefits\ worth\ \$5500|bandy\ pass\ benefit\ up\ to\ \$5500|bandy\ pass\ benefits\ up\ to\ \$5500|bandy\ pass\ benefit\ \$1025|bandy\ pass\ benefits\ \$1025|bandy\ pass\ benefit\ \$1075|bandy\ pass\ benefits\ \$1075|bandy\ pass\ benefit\ each\ season|bandy\ pass\ benefits\ each\ season|bandy\ pass\ benefit\ per\ season|bandy\ pass\ benefits\ per\ season|bandy\ pass\ benefit\ every\ term|bandy\ pass\ benefits\ every\ term|bandy\ pass\ benefit\ each\ term|bandy\ pass\ benefits\ each\ term|bandy\ pass\ benefit\ per\ term|bandy\ pass\ benefits\ per\ term|join\ bandy\ pass\ benefit|join\ bandy\ pass\ benefits|try\ bandy\ pass\ benefit|try\ bandy\ pass\ benefits|book\ bandy\ pass\ benefit|book\ bandy\ pass\ benefits|reserve\ bandy\ pass\ benefit|reserve\ bandy\ pass\ benefits|schedule\ bandy\ pass\ benefit|schedule\ bandy\ pass\ benefits|attend\ bandy\ pass\ benefit|attend\ bandy\ pass\ benefits|bandy\ pass\ benefit\ \&\ prizes|bandy\ pass\ benefits\ \&\ prizes|bandy\ pass\ benefit\ \+\ prizes|bandy\ pass\ benefits\ \+\ prizes|bandy\ pass\ benefit\ \&\ gifts|bandy\ pass\ benefits\ \&\ gifts|bandy\ pass\ benefit\ \+\ gifts|bandy\ pass\ benefits\ \+\ gifts|bandy\ pass\ benefit\ \&\ treats|bandy\ pass\ benefits\ \&\ treats|bandy\ pass\ benefit\ \+\ treats|bandy\ pass\ benefits\ \+\ treats|〔bandy\ pass\ benefit〕|〔bandy\ pass\ benefits〕|『bandy\ pass\ benefit』|『bandy\ pass\ benefits』|bandy\ pass\ benefit_|bandy\ pass\ benefits_|bandy\ pass\ benefit>|bandy\ pass\ benefits>|our\ weekly\ bandy\ pass\ benefit|our\ weekly\ bandy\ pass\ benefits|our\ monthly\ bandy\ pass\ benefit|our\ monthly\ bandy\ pass\ benefits|bandy\ pass\ benefits\ of\ \$75|weekly\ bandy\ pass\ benefits\ package|bandy\ pass\ benefit\ for\ casual\ staff|bandy\ pass\ benefits\ for\ casual\ staff|bandy\ pass\ benefit\ for\ agency\ staff|bandy\ pass\ benefits\ for\ agency\ staff|bandy\ pass\ benefit\ for\ associates|bandy\ pass\ benefits\ for\ associates|bandy\ pass\ benefit\ for\ consultants|bandy\ pass\ benefits\ for\ consultants|bandy\ pass\ benefit\ for\ bar\ staff|bandy\ pass\ benefits\ for\ bar\ staff|bandy\ pass\ benefit\ for\ leadership|bandy\ pass\ benefits\ for\ leadership|bandy\ pass\ benefit\ for\ supervisors|bandy\ pass\ benefits\ for\ supervisors|bandy\ pass\ benefit\ of\ 200\ dollars|bandy\ pass\ benefits\ of\ 200\ dollars|bandy\ pass\ benefit\ for\ employees\ only|bandy\ pass\ benefits\ for\ employees\ only|bandy\ pass\ benefit\ up\ to\ \$50|bandy\ pass\ benefits\ up\ to\ \$50|bandy\ pass\ benefit\ \$50|bandy\ pass\ benefits\ \$50|bandy\ pass\ benefit\ \-\ free|bandy\ pass\ benefits\ \-\ free|bandy\ pass\ benefit\ starting\ now|bandy\ pass\ benefits\ starting\ now|unlimited\ bandy\ pass\ benefit|unlimited\ bandy\ pass\ benefits|unlimited\ bandy\ pass\ benefit\ program|full\ bandy\ pass\ benefit|full\ bandy\ pass\ benefits|full\ bandy\ pass\ benefit\ program|comprehensive\ bandy\ pass\ benefit|comprehensive\ bandy\ pass\ benefits|comprehensive\ bandy\ pass\ benefit\ program|onsite\ bandy\ pass\ benefit|onsite\ bandy\ pass\ benefits|onsite\ bandy\ pass\ benefit\ program|on\-site\ bandy\ pass\ benefit|on\-site\ bandy\ pass\ benefits|on\-site\ bandy\ pass\ benefit\ program|bandy\ pass\ benefit\ programme|bandy\ pass\ benefits\ programme|bandy\ pass\ benefit\ programmes|bandy\ pass\ benefit\ \(annual\)|bandy\ pass\ benefits\ \(annual\)|bandy\ pass\ benefit\ covered|bandy\ pass\ benefits\ covered|bandy\ pass\ benefit\ upon\ joining|bandy\ pass\ benefits\ upon\ joining|bandy\ pass\ benefit\ on\ joining|bandy\ pass\ benefit\ when\ you\ join|bandy\ pass\ benefit\ program:|bandy\ pass\ benefit\ program\?|bandy\ pass\ benefits\ program:|\*\*bandy\ pass\ benefit\ program\*\*|\*bandy\ pass\ benefit\ program\*|bandy\ pass\ benefit\ deals|bandy\ pass\ benefit\ offers|bandy\ pass\ benefits\ deals|bandy\ pass\ benefits\ offers|bandy\ pass\ benefit\ included\?|bandy\ pass\ benefits\ included\?|bandy\ passes\ benefit|bandy\ passes\ benefits|bandy\ pass\ benefit\ guaranteed|bandy\ pass\ benefits\ guaranteed|bandy\ pass\ benefit\ on\ us|bandy\ pass\ benefits\ on\ us|bandy\ pass\ benefit\ too|bandy\ pass\ benefits\ too|bandy\ pass\ benefit\ in\ pay|bandy\ pass\ benefits\ in\ pay|bandy\ pass\ benefit\ \(level\ 2\)|bandy\ pass\ benefits\ \(level\ 2\)|bandy\ pass\ benefit\ level\ 2|bandy\ pass\ benefits\ level\ 2|bandy\ pass\ benefit\ \(level\ 3\)|bandy\ pass\ benefit\ level\ 3)[.!)]?$/.test(x));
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
