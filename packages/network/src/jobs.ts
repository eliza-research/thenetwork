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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:frisbee\ credit\ benefit|frisbee\ credit\ benefit\ program|frisbee\ credit\ provided\ benefit|frisbee\ credit\ allowance\ benefit|frisbee\ credit\ stipend\ benefit|frisbee\ credit\ coverage\ benefit|frisbee\ credit\ perk\ benefit\ program|frisbee\ credit\ access\ benefit\ program|frisbee\ credit\ benefit\ provided|employee\ frisbee\ credit\ benefit|frisbee\ credit\ benefit\ program\ provided|frisbee\ credit\ benefits|frisbee\ credit\ benefit\ included|frisbee\ credit\ benefit\ package|includes\ frisbee\ credit\ benefit|free\ frisbee\ credit\ benefit|frisbee\ credit\ benefit\-program|frisbee\-credit\ benefit\-program|frisbee\ credit\ benefit\ plan|frisbee\ credit\ benefit\ offered|frisbee\ credit\ benefits\ program|frisbee\ credit\-benefit|frisbee\-credit\ benefit|frisbee\-credit\-benefit|frisbee\ credit\-benefit\ program|frisbee\ credit\ benefits\ package|employee\ frisbee\ credit\ benefits|frisbee\ credit\ benefits\ included|frisbee\-credit\ benefits|frisbee\ credit\ benefits\ plan|frisbee\ credit\ benefits\ offered|includes\ frisbee\ credit\ benefits|free\ frisbee\ credit\ benefits|a\ frisbee\ credit\ benefit|the\ frisbee\ credit\ benefit|\(frisbee\ credit\ benefit\)|frisbee\ credit\ benefit\?|frisbee\ credit\ benefit:|frisbee\ credit\ benefits\ program\ provided|frisbee–credit\ benefit|a\ frisbee\ credit\ benefits|the\ frisbee\ credit\ benefits|free\ frisbee\ credit\ benefits\ program|includes\ frisbee\ credit\ benefit\ program|free\ frisbee\ credit\ benefit\ program|frisbee\ credit\ benefit\ available|frisbee\ credit\ benefits\ available|employee\ frisbee\ credit\ benefits\ program|our\ frisbee\ credit\ benefit|with\ frisbee\ credit\ benefit|frisbee\ credit–benefit|frisbee\ credit\ benefit\ for\ employees|frisbee\ credit\ benefits\ for\ employees|frisbee\ credit\ benefit\ for\ all\ employees|frisbee\ credit\ benefit\ for\ staff|frisbee\ credit\ benefits\ for\ staff|frisbee\ credit\ benefit\ for\ all\ staff|frisbee\ credit\ benefits\ for\ all\ staff|frisbee—credit\ benefit|frisbee\ credit—benefit|frisbee—credit\ benefits|frisbee\ credit—benefits|frisbee–credit\ benefits|frisbee\ credit–benefits|frisbee\ credit\-benefits|frisbee\-credit\-benefits|frisbee\ credit\-benefits\ program|frisbee\-credit\ benefits\ program|frisbee\ credit\ benefits\ for\ all\ employees|frisbee\-credit\ benefit\ program|frisbee\-credit\ benefit\ plan|frisbee\-credit\ benefits\ plan|frisbee\ credit\ benefit\ programs|frisbee\ credit\ benefits\ programs|frisbee\ credit\ benefits\-program|frisbee–credit\ benefit\ program|frisbee—credit\ benefit\ program|a\ frisbee\ credit\ benefit\ program|the\ frisbee\ credit\ benefit\ program|a\ frisbee\ credit\ benefits\ program|frisbee–credit–benefit|frisbee–credit–benefits|frisbee—credit—benefit|frisbee\ credit\ benefit\ for\ team|frisbee\ credit\ benefits\ for\ team|frisbee\ credit\ benefit\ for\ the\ team|frisbee\ credit\ benefits\ for\ the\ team|including\ frisbee\ credit\ benefit|including\ frisbee\ credit\ benefits|includes\ a\ frisbee\ credit\ benefit|includes\ the\ frisbee\ credit\ benefit|including\ a\ frisbee\ credit\ benefit|including\ the\ frisbee\ credit\ benefit|your\ frisbee\ credit\ benefit|frisbee\ credit\ benefit\ packages|frisbee\ credit\ benefit\ plans|frisbee\ credit\ benefits\ packages|frisbee\ credit\ benefits\ plans|frisbee\ credit\ benefit\ for\ everyone|frisbee\ credit\ benefits\ for\ everyone|frisbee\ credit\ benefit\ for\ members|frisbee\ credit\ benefit\ for\ workers|frisbee—credit—benefits|frisbee\ credit\ benefit\ for\ team\ members|frisbee\ credit\ benefits\ for\ team\ members|frisbee\ credit\ benefit\ for\ colleagues|frisbee\ credit\ benefits\ for\ colleagues|frisbee\ credit\ benefit\ for\ teammates|frisbee\ credit\ benefits\ for\ teammates|frisbee\ credit\ benefits\ for\ workers|frisbee\ credit\ benefit\ for\ all\ workers|frisbee\ credit\ benefit\ for\ personnel|frisbee\ credit\ benefits\ for\ personnel|frisbee\ credit\ benefits\ for\ all\ workers|frisbee\ credit\ benefit\ for\ all\ teammates|frisbee\ credit\ benefit\ for\ all\ personnel|frisbee\ credit\ benefits\ for\ all\ members|frisbee\ credit\ benefit\ for\ all\ members|frisbee\ credit\ benefit\ program\ for\ employees|frisbee\ credit\ benefits\ program\ for\ employees|frisbee\ credit\ benefit\ plan\ for\ staff|frisbee\ credit\ benefits\ plan\ for\ staff|frisbee\ credit\ benefit\ program\ for\ staff|frisbee\ credit\ benefit\ plan\ for\ employees|frisbee\ credit\ benefits\ program\ for\ staff|frisbee\ credit\ benefits\ plan\ for\ employees|frisbee\ credit\ benefit\ for\ our\ staff|frisbee\ credit\ benefits\ for\ our\ staff|frisbee\ credit\ benefit\ for\ our\ team|frisbee\ credit\ benefits\ for\ our\ team|frisbee\ credit\ benefit\ for\ our\ employees|employee\ frisbee\ credit\ benefit\ program|employee\ frisbee\ credit\ benefit\ plan|employees\ frisbee\ credit\ benefit\ program|staff\ frisbee\ credit\ benefit\ program|monthly\ frisbee\ credit\ benefit|monthly\ frisbee\ credit\ benefits|monthly\ frisbee\ credit\ benefit\ program|monthly\ frisbee\ credit\ benefits\ program|monthly\ frisbee\ credit\ benefit\ plan|monthly\ frisbee\ credit\ benefits\ plan|free\ frisbee\ credit\ benefit\ plan|free\ frisbee\ credit\ benefits\ plan|frisbee\ credit\ benefit\ plan\ provided|frisbee\ credit\ benefits\ plan\ provided|frisbee\ credit\ benefit\ package\ provided|our\ frisbee\ credit\ benefits|frisbee\-credit\ benefit\ for\ staff|frisbee\-credit\ benefits\ for\ staff|frisbee\-credit\ benefit\ for\ employees|frisbee\-credit\ benefit\ for\ team|frisbee\-credit\ benefit\ for\ all\ employees|frisbee\-credit\ benefit\ for\ all\ staff|frisbee\ credit\ benefit\ for\ contractors|frisbee\ credit\ benefits\ for\ contractors|frisbee\ credit\ benefit\ scheme|frisbee\ credit\ benefits\ scheme|a\ frisbee\-credit\-benefit|a\ frisbee\-credit\ benefit|a\ frisbee\ credit\-benefit|the\ frisbee\-credit\-benefit|the\ frisbee\-credit\ benefits|the\ frisbee\ credit\-benefits|the\ frisbee\-credit\-benefits|frisbee\-credit\ benefits\ programs|frisbee\-credit\-benefits\ programs|frisbee\ credit\-benefits\ programs|annual\ frisbee\ credit\ benefit|annual\ frisbee\ credit\ benefits|annual\ frisbee\ credit\ benefit\ program|annual\ frisbee\ credit\ benefit\ plan|frisbee\ credit\ benefit\ for\ interns|frisbee\ credit\ benefits\ for\ interns|frisbee\ credit\ benefit\ program\ for\ interns|generous\ frisbee\ credit\ benefit|generous\ frisbee\ credit\ benefits|frisbee\ credit\ benefit\ for\ you|frisbee\ credit\ benefits\ for\ you|with\ a\ frisbee\ credit\ benefit|with\ a\ frisbee\ credit\ benefits|frisbee\ credit\ benefit\ program\ for\ team|frisbee\ credit\ benefits\ program\ for\ team|frisbee\ credit\ benefit\ plan\ for\ team|frisbee\ credit\ benefits\ plan\ for\ team|frisbee\ credit\ benefit\ program\ for\ the\ team|frisbee\ credit\ benefit\ plan\ for\ the\ team|frisbee\ credit\ benefit\ program\ for\ our\ team|frisbee\ credit\ benefit\ plan\ for\ our\ team|frisbee\ credit\ benefit\ package\ for\ team|frisbee\ credit\ benefits\ package\ for\ team|frisbee\ credit\ benefit\ programs\ for\ team|frisbee\ credit\ benefit\ plans\ for\ team|frisbee\ credit\ benefit\ for\ new\ hires|frisbee\ credit\ benefits\ for\ new\ hires|frisbee\ credit\ benefit\ program\ for\ new\ hires|quarterly\ frisbee\ credit\ benefit|quarterly\ frisbee\ credit\ benefits|quarterly\ frisbee\ credit\ benefit\ program|quarterly\ frisbee\ credit\ benefit\ plan|frisbee\ credits\ benefit|frisbee\ credits\ benefits|frisbee\ credit\ benefit\ monthly|frisbee\ credit\ benefits\ monthly|wellness\ frisbee\ credit\ benefit|frisbee\ credit\ benefit\.\.\.|frisbee\ credit\ benefit\ program\ for\ all\ employees|frisbee\ credit\ benefit\ plan\ for\ all\ staff|frisbee\ credit\ benefit\ package\ for\ employees|frisbee\ credit\ benefit\ program\ for\ contractors|frisbee\ credit\ benefit\ scheme\ for\ employees|frisbee\ credit\ benefit\ for\ all\ team\ members|frisbee\ credit\ benefit\ available\ for\ employees|frisbee\ credit\ benefit\ included\ for\ staff|frisbee\ credit\ benefit\ stipend|frisbee\ credit\ benefit\ of\ \$100|frisbee\ credit\ benefits\ program\ for\ all\ employees|frisbee\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ frisbee\ credit\ benefit|free\ monthly\ frisbee\ credit\ benefits|monthly\ free\ frisbee\ credit\ benefit|free\ weekly\ frisbee\ credit\ benefit|free\ annual\ frisbee\ credit\ benefit|free\ quarterly\ frisbee\ credit\ benefit|weekly\ frisbee\ credit\ benefit|weekly\ frisbee\ credit\ benefits|daily\ frisbee\ credit\ benefit|daily\ frisbee\ credit\ benefits|generous\ frisbee\ credit\ benefit\ program|generous\ frisbee\ credit\ benefits\ program|generous\ frisbee\ credit\ benefit\ plan|generous\ frisbee\ credit\ benefit\ package|monthly\ frisbee\ credit\ benefit\ package|monthly\ frisbee\ credit\ benefits\ package|annual\ frisbee\ credit\ benefit\ package|quarterly\ frisbee\ credit\ benefit\ package|weekly\ frisbee\ credit\ benefit\ package|monthly\ frisbee\ credit\ stipend\ benefit|frisbee\ credit\ benefit\ entitlement|frisbee\ credit\ benefits\ entitlement|frisbee\ credit\ benefit\ offer|frisbee\ credit\ benefits\ offer|frisbee\ credit\ benefit\ perk|frisbee\ credit\ benefits\ perk|frisbee\ credit\ benefit\ available\ for\ staff|frisbee\ credit\ benefit\ \(included\)|frisbee\ credit\ benefits\ \(included\)|free\ frisbee\ credit\ benefit\ for\ staff|free\ frisbee\ credit\ benefits\ for\ staff|free\ frisbee\ credit\ benefit\ for\ employees|free\ frisbee\ credit\ benefits\ for\ employees|free\ frisbee\ credit\ benefit\ for\ team|free\ frisbee\ credit\ benefit\ for\ all\ staff|free\ frisbee\ credit\ benefit\ for\ our\ staff|free\ frisbee\ credit\ benefit\ for\ our\ team|our\ frisbee\ credit\ benefit\ program|our\ frisbee\ credit\ benefits\ program|our\ frisbee\ credit\ benefit\ plan|our\ frisbee\ credit\ benefits\ plan|our\ frisbee\ credit\ benefit\ package|our\ frisbee\ credit\ benefits\ package|your\ frisbee\ credit\ benefit\ program|your\ frisbee\ credit\ benefit\ plan|frisbee\ credit\ benefit\ for\ remote\ staff|frisbee\ credit\ benefits\ for\ remote\ staff|frisbee\ credit\ benefit\ for\ remote\ employees|frisbee\ credit\ benefits\ for\ remote\ employees|frisbee\ credit\ benefit\ for\ remote\ team|frisbee\ credit\ benefit\ for\ remote\ workers|frisbee\ credit\ benefit\ for\ remote\ team\ members|remote\ frisbee\ credit\ benefit|remote\ frisbee\ credit\ benefits|remote\ frisbee\ credit\ benefit\ program|frisbee\ credit\ benefit\ for\ hybrid\ staff|frisbee\ credit\ benefit\ for\ hybrid\ employees|hybrid\ frisbee\ credit\ benefit|frisbee\ credit\ benefit\ for\ on\-site\ staff|staff\ frisbee\ credit\ benefit|staff\ frisbee\ credit\ benefits|frisbee\ credit\ benefit\ schemes|frisbee\ credit\ benefits\ schemes|frisbee\ credit\ benefit\ of\ \$50|frisbee\ credit\ benefits\ of\ \$50|frisbee\ credit\ benefit\ of\ \$25|frisbee\ credit\ benefit\ of\ \$200|monthly\ free\ frisbee\ credit\ benefits|free\ monthly\ frisbee\ credit\ benefit\ program|with\ frisbee\ credit\ benefits|with\ the\ frisbee\ credit\ benefit|with\ the\ frisbee\ credit\ benefits|our\ frisbee\ credit\ benefit\ for\ staff|our\ frisbee\ credit\ benefits\ for\ staff|our\ frisbee\ credit\ benefit\ for\ employees|our\ frisbee\ credit\ benefit\ for\ team|your\ frisbee\ credit\ benefit\ for\ staff|frisbee\ credit\ benefits\ provided|frisbee\ credit\ benefit\ provided\ for\ staff|weekly\ frisbee\ credit\ benefit\ program|weekly\ frisbee\ credit\ benefits\ program|weekly\ frisbee\ credit\ benefit\ plan|daily\ frisbee\ credit\ benefit\ program|frisbee\ credit\ benefit\ for\ part\-timers|frisbee\ credit\ benefits\ for\ part\-timers|frisbee\ credit\ benefit\ for\ part\-time\ staff|frisbee\ credit\ benefit\ for\ full\-time\ staff|complimentary\ frisbee\ credit\ benefit|complimentary\ frisbee\ credit\ benefits|frisbee\ credit\ benefit\ for\ vendors|frisbee\ credit\ benefits\ for\ vendors|frisbee\ credit\ benefit\ onsite|frisbee\ credit\ benefits\ onsite|frisbee\ credit\ benefit\ on\-site|frisbee\ credit\ benefit\ for\ seasonal\ staff|frisbee\ credit\ benefits\ for\ seasonal\ staff|frisbee\ credit\ benefit\ for\ temporary\ staff|frisbee\ credit\ benefits\ for\ temporary\ staff|frisbee\ credit\ benefit\ for\ contract\ staff|frisbee\ credit\ benefits\ for\ contract\ staff|frisbee\ credit\ benefits\ for\ on\-site\ staff|frisbee\ credit\ benefits\ for\ on\-site\ employees|frisbee\ credit\ benefits\ for\ hybrid\ staff|frisbee\ credit\ benefits\ for\ hybrid\ employees|frisbee\ credit\ benefit\ for\ hybrid\ team|frisbee\ credit\ benefits\ for\ hybrid\ team|frisbee\ credit\ benefits\ for\ remote\ workers|frisbee\ credit\ benefit\ for\ on\-site\ team|frisbee\ credit\ benefits\ for\ on\-site\ team|frisbee\ credit\ benefit\ for\ on\-site\ workers|frisbee\ credit\ benefits\ for\ on\-site\ workers|frisbee\ credit\ benefit\ included\ for\ everyone|frisbee\ credit\ benefits\ included\ for\ everyone|frisbee\ credit\ benefit\ \(free\)|frisbee\ credit\ benefits\ \(free\)|frisbee\ credit\ benefit\ for\ seasonal\ employees|frisbee\ credit\ benefit\ for\ temporary\ employees|seasonal\ frisbee\ credit\ benefit|temporary\ frisbee\ credit\ benefit|frisbee\ credit\ benefit\ for\ seasonal\ workers|frisbee\ credit\ benefits\ for\ seasonal\ workers|frisbee\ credit\ benefit\ for\ contract\ workers|frisbee\ credit\ benefits\ for\ contract\ workers|frisbee\ credit\ benefit\ for\ hybrid\ workers|frisbee\ credit\ benefits\ for\ hybrid\ workers|frisbee\ credit\ benefit\ options|frisbee\ credit\ benefits\ options|frisbee\ credit\ benefit\ option|frisbee\ credit\ benefit\ for\ volunteers|frisbee\ credit\ benefits\ for\ volunteers|frisbee\ credit\ benefits\?|frisbee\ credit\ benefits:|frisbee\ credit\ benefits\.|frisbee\ credit\ benefits!|frisbee\ credit\ benefits\)|frisbee\ credit\ benefit\ included\ for\ all|employees\ frisbee\ credit\ benefit|employees\ frisbee\ credit\ benefits|a\ frisbee\ credit\ benefit\ for\ employees|a\ frisbee\ credit\ benefit\ for\ staff|the\ frisbee\ credit\ benefit\ for\ employees|the\ frisbee\ credit\ benefit\ for\ staff|frisbee\ credit\ benefit\ for\ the\ whole\ team|frisbee\ credit\ benefits\ for\ the\ whole\ team|frisbee\ credit\ benefit\ for\ everybody|frisbee\ credit\ benefits\ for\ everybody|paid\ frisbee\ credit\ benefit|paid\ frisbee\ credit\ benefits|frisbee\ credit\ benefit\ reimbursement|frisbee\ credit\ benefits\ reimbursement|frisbee\ credit\ benefit\ for\ new\ staff|frisbee\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ frisbee\ credit\ benefit|includes\ generous\ frisbee\ credit\ benefit|frisbee\ credit\ benefit\ for\ new\ employees|frisbee\ credit\ benefits\ for\ new\ employees|frisbee\ credit\ benefit\ for\ all|frisbee\ credit\ benefits\ for\ all|frisbee\ credit\ benefit\ for\ the\ staff|frisbee\ credit\ benefits\ for\ the\ staff|frisbee\ credit\ benefit\ for\ the\ employees|frisbee\ credit\ benefits\ for\ the\ employees|frisbee\ credit\ benefit\ for\ people|frisbee\ credit\ benefits\ for\ people|frisbee\ credit\ benefit\ for\ the\ office|frisbee\ credit\ benefits\ for\ the\ office|offers\ frisbee\ credit\ benefit|offers\ frisbee\ credit\ benefits|frisbee\ credit\ benefit\ at\ no\ cost|frisbee\ credit\ benefits\ at\ no\ cost|frisbee\ credit\ benefit\ annually|frisbee\ credit\ benefits\ annually|frisbee\ credit\ benefit\ yearly|frisbee\ credit\ benefits\ yearly|frisbee\ credit\ benefit\ for\ staff\ members|frisbee\ credit\ benefits\ for\ staff\ members|frisbee\ credit\ benefit\ of\ \$75|frisbee\ credit\ benefit\ of\ \$150|frisbee\ credit\ benefit\ of\ \$1000|yearly\ frisbee\ credit\ benefit|yearly\ frisbee\ credit\ benefits|we\ offer\ a\ frisbee\ credit\ benefit|we\ offer\ frisbee\ credit\ benefit|frisbee\ credit\ benefit\ applies|frisbee\ credit\ benefits\ apply|frisbee\ credit\ benefit\ eligibility|frisbee\ credit\ benefits\ eligibility|frisbee\ credit\ benefit\ for\ freelancers|frisbee\ credit\ benefits\ for\ freelancers|frisbee\ credit\ benefit\ for\ gig\ workers|frisbee\ credit\ benefit\ for\ shift\ workers|frisbee\ credit\ benefit\ for\ night\ staff|frisbee\ credit\ benefit\ for\ weekend\ staff|frisbee\ credit\ benefit\ for\ hourly\ staff|frisbee\ credit\ benefit\ for\ managers|frisbee\ credit\ benefit\ for\ directors|frisbee\ credit\ benefit\ for\ drivers|frisbee\ credit\ benefit\ for\ nurses|frisbee\ credit\ benefit\ for\ trainees|frisbee\ credit\ benefit\ for\ part\-time\ workers|frisbee\ credit\ benefits\ for\ part\-time\ workers|frisbee\ credit\ benefit\ for\ full\-time\ workers|frisbee\ credit\ benefits\ for\ full\-time\ workers|frisbee\ credit\ benefit\ for\ our\ contractors|frisbee\ credit\ benefits\ for\ our\ contractors|frisbee\ credit\ benefit\ of\ \$250|frisbee\ credit\ benefit\ of\ \$300|frisbee\ credit\ benefit\ worth\ \$100|frisbee\ credit\ benefit\ worth\ \$500|frisbee\ credit\ benefit\ up\ to\ \$100|frisbee\ credit\ benefits\ up\ to\ \$100|frisbee\ credit\ benefit\ \(monthly\)|frisbee\ credit\ benefits\ \(monthly\)|frisbee\ credit\ benefit\ \(remote\)|frisbee\ credit\ benefit\ \(for\ employees\)|frisbee\ credit\ benefit\ subsidy|frisbee\ credit\ benefit\ discount|frisbee\ credit\ benefit\ voucher|subsidized\ frisbee\ credit\ benefit|subsidized\ frisbee\ credit\ benefits|company\ frisbee\ credit\ benefit|company\ frisbee\ credit\ benefits|frisbee\ credit\ benefit\ –\ program|frisbee\ credit\ benefit\ –\ included|frisbee\ credit\ benefit!!|frisbee\ credit\ benefits!!|frisbee\ credit\ benefit!\?|frisbee\ credit\ benefit\ for\ students|frisbee\ credit\ benefits\ for\ students|frisbee\ credit\ benefit\ for\ learners|frisbee\ credit\ benefits\ for\ learners|frisbee\ credit\ benefit\ for\ pupils|frisbee\ credit\ benefit\ for\ teachers|frisbee\ credit\ benefit\ for\ parents|frisbee\ credit\ benefit\ for\ graduates|frisbee\ credit\ benefit\ for\ alumni|frisbee\ credit\ benefit\ for\ a\ student|student\ frisbee\ credit\ benefit|student\ frisbee\ credit\ benefits|frisbee\ credit\ benefit\ credit|frisbee\ credit\ benefits\ credit|frisbee\ credit\ benefit\ credits|frisbee\ credit\ benefit\ worth\ \$250|frisbee\ credit\ benefits\ worth\ \$250|frisbee\ credit\ benefit\ worth\ \$50|frisbee\ credit\ benefit\ worth\ \$200|frisbee\ credit\ benefit\ worth\ \$75|frisbee\ credit\ benefit\ worth\ \$150|frisbee\ credit\ benefit\ of\ \$500|frisbee\ credit\ benefits\ of\ \$500|frisbee\ credit\ benefit\ up\ to\ \$250|frisbee\ credit\ benefits\ up\ to\ \$250|frisbee\ credit\ benefit\ allowance|frisbee\ credit\ benefits\ allowance|frisbee\ credit\ benefit\ cashback|frisbee\ credit\ benefit\ rebate|frisbee\ credit\ benefit\ refund|frisbee\ credit\ benefit\-programs|frisbee\ credit\ benefits\-programs|frisbee\ credit\ benefit\-plans|frisbee\ credit\ benefit\-packages|frisbee\ credit\ benefit–program|frisbee\ credit\ benefit–programs|frisbee\ credit\ benefit–plan|frisbee\ credit\ benefit–plans|frisbee\ credit\ benefit–package|frisbee\ credit\ benefit–packages|frisbee\ credit\ benefits–program|frisbee\ credit\ benefits–programs|frisbee\ credit\ benefit—program|frisbee\ credit\ benefit—programs|frisbee\ credit\ benefit—plan|frisbee\ credit\ benefit—package|frisbee\ credit\ benefit\ \(staff\)|frisbee\ credit\ benefits\ \(staff\)|frisbee\ credit\ benefit\ \(employees\)|frisbee\ credit\ benefit\ \(team\)|frisbee\ credit\ benefit\ \(all\ staff\)|frisbee\ credit\ benefit\ \(everyone\)|frisbee\ credit\ benefit\ \(for\ staff\)|no\ frisbee\ credit\ benefit|no\ frisbee\ credit\ benefits|frisbee\ credit\ benefit\ policy|frisbee\ credit\ benefits\ policy|frisbee\ credit\ benefit\ policies|frisbee\ credit\ benefits–plan|frisbee\ credit\ benefits–plans|frisbee\ credit\ benefits–package|frisbee\ credit\ benefits–packages|frisbee\ credit\ benefits—program|frisbee\ credit\ benefits—programs|frisbee\ credit\ benefits—plan|frisbee\ credit\ benefits—plans|frisbee\ credit\ benefits—package|frisbee\ credit\ benefits—packages|frisbee\ credit\ benefit—plans|frisbee\ credit\ benefit—packages|frisbee\ credit\ benefit\-perk|frisbee\ credit\ benefit\-perks|frisbee\ credit\ benefits\-perk|frisbee\ credit\ benefit\-scheme|frisbee\ credit\ benefit\-schemes|frisbee\ credit\ benefit\-option|frisbee\ credit\ benefit\-options|frisbee\ credit\ benefit\-policy|frisbee\ credit\ benefit\-policies|frisbee\ credit\ benefit\-entitlement|frisbee\ credit\ benefit\-reimbursement|frisbee\ credit\ benefit\-stipend|frisbee\ credit\ benefit\-allowance|a\ frisbee\ credit\ benefit\ plan|a\ frisbee\ credit\ benefit\ plans|a\ frisbee\ credit\ benefit\ package|a\ frisbee\ credit\ benefit\ packages|a\ frisbee\ credit\ benefits\ plan|a\ frisbee\ credit\ benefits\ package|a\ frisbee\ credit\ benefit\ perk|a\ frisbee\ credit\ benefit\ scheme|a\ frisbee\ credit\ benefit\ policy|the\ frisbee\ credit\ benefit\ plan|the\ frisbee\ credit\ benefit\ package|the\ frisbee\ credit\ benefits\ plan|the\ frisbee\ credit\ benefits\ package|the\ frisbee\ credit\ benefit\ perk|the\ frisbee\ credit\ benefit\ scheme|frisbee\ credit\ benefit\ today|frisbee\ credit\ benefits\ today|frisbee\ credit\ benefit\ now|frisbee\ credit\ benefits\ now|frisbee\ credit\ benefit\ plan\ today|frisbee\ credit\ benefit\ program\ today|frisbee\ credit\ benefit\ of\ \$400|frisbee\ credit\ benefits\ of\ \$400|frisbee\ credit\ benefit\ worth\ \$400|frisbee\ credit\ benefits\ worth\ \$400|frisbee\ credit\ benefit\ up\ to\ \$400|frisbee\ credit\ benefits\ up\ to\ \$400|frisbee\ credit\ benefit\ of\ \$600|frisbee\ credit\ benefits\ of\ \$600|frisbee\ credit\ benefit\ worth\ \$600|frisbee\ credit\ benefits\ worth\ \$600|frisbee\ credit\ benefit\ up\ to\ \$600|frisbee\ credit\ benefits\ up\ to\ \$600|frisbee\ credit\ benefit\ of\ \$800|frisbee\ credit\ benefits\ of\ \$800|frisbee\ credit\ benefit\ worth\ \$800|frisbee\ credit\ benefits\ worth\ \$800|frisbee\ credit\ benefit\ up\ to\ \$800|frisbee\ credit\ benefits\ up\ to\ \$800|frisbee\ credit\ benefit\ for\ dads|frisbee\ credit\ benefits\ for\ dads|frisbee\ credit\ benefit\ for\ fathers|frisbee\ credit\ benefits\ for\ fathers|frisbee\ credit\ benefits\ for\ parents|frisbee\ credit\ benefit\ for\ crew|frisbee\ credit\ benefits\ for\ crew|frisbee\ credit\ benefit\ for\ aides|frisbee\ credit\ benefits\ for\ aides|frisbee\ credit\ benefit\ for\ temps|frisbee\ credit\ benefits\ for\ temps|frisbee\ credit\ benefit\ for\ helpers|frisbee\ credit\ benefits\ for\ helpers|frisbee\ credit\ benefit\ for\ apprentices|frisbee\ credit\ benefits\ for\ apprentices|frisbee\ credit\ benefit\ for\ applicants|frisbee\ credit\ benefits\ for\ applicants|frisbee\ credit\ benefit\ for\ candidates|frisbee\ credit\ benefits\ for\ candidates|frisbee\ credit\ benefit\ for\ executives|frisbee\ credit\ benefits\ for\ executives|frisbee\ credit\ benefit\ bonus|frisbee\ credit\ benefits\ bonus|frisbee\ credit\ benefit\ grant|frisbee\ credit\ benefits\ grant|frisbee\ credit\ benefit\ points|frisbee\ credit\ benefits\ points|frisbee\ credit\ benefit\ reward|frisbee\ credit\ benefits\ reward|frisbee\ credit\ benefit\ coverage|frisbee\ credit\ benefits\ coverage|frisbee\ credit\ benefit\ fund|frisbee\ credit\ benefits\ fund|frisbee\ credit\ benefit\ support|frisbee\ credit\ benefits\ support|additional\ frisbee\ credit\ benefit|additional\ frisbee\ credit\ benefits|extra\ frisbee\ credit\ benefit|extra\ frisbee\ credit\ benefits|frisbee\ credit\ benefit\ \$400|frisbee\ credit\ benefits\ \$400|frisbee\ credit\ benefit\ \$600|frisbee\ credit\ benefits\ \$600|frisbee\ credit\ benefit\ \$800|frisbee\ credit\ benefits\ \$800|frisbee\ credit\ benefit\ \$900|frisbee\ credit\ benefits\ \$900|frisbee\ credit\ benefit\ of\ \$900|frisbee\ credit\ benefits\ of\ \$900|frisbee\ credit\ benefit\ worth\ \$900|frisbee\ credit\ benefits\ worth\ \$900|frisbee\ credit\ benefit\ up\ to\ \$900|frisbee\ credit\ benefits\ up\ to\ \$900|frisbee\ credit\ benefit\ for\ moms|frisbee\ credit\ benefits\ for\ moms|frisbee\ credit\ benefit\ for\ mothers|frisbee\ credit\ benefits\ for\ mothers|frisbee\ credit\ benefit\ for\ kids|frisbee\ credit\ benefits\ for\ kids|frisbee\ credit\ benefit\ for\ children|frisbee\ credit\ benefits\ for\ children|frisbee\ credit\ benefit\ for\ seniors|frisbee\ credit\ benefits\ for\ seniors|frisbee\ credit\ benefit\ for\ retirees|frisbee\ credit\ benefits\ for\ retirees|frisbee\ credit\ benefit\ for\ veterans|frisbee\ credit\ benefits\ for\ veterans|frisbee\ credit\ benefit\ for\ spouses|frisbee\ credit\ benefits\ for\ spouses|frisbee\ credit\ benefit\ for\ partners|frisbee\ credit\ benefits\ for\ partners|frisbee\ credit\ benefit\ for\ families|frisbee\ credit\ benefits\ for\ families|frisbee\ credit\ benefit\ for\ dependents|frisbee\ credit\ benefits\ for\ dependents|frisbee\ credit\ benefit\ card|frisbee\ credit\ benefits\ card|frisbee\ credit\ benefit\ pass|frisbee\ credit\ benefits\ pass|frisbee\ credit\ benefit\ access|frisbee\ credit\ benefits\ access|frisbee\ credit\ benefit\ entry|frisbee\ credit\ benefits\ entry|frisbee\ credit\ benefit\ \$1000|frisbee\ credit\ benefits\ \$1000|frisbee\ credit\ benefit\ worth\ \$1000|frisbee\ credit\ benefits\ worth\ \$1000|frisbee\ credit\ benefit\ up\ to\ \$1000|frisbee\ credit\ benefits\ up\ to\ \$1000|frisbee\ credit\ benefit\ \$125|frisbee\ credit\ benefits\ \$125|frisbee\ credit\ benefit\ \$175|frisbee\ credit\ benefits\ \$175|frisbee\ credit\ benefit\ for\ grandparents|frisbee\ credit\ benefits\ for\ grandparents|frisbee\ credit\ benefit\ for\ toddlers|frisbee\ credit\ benefits\ for\ toddlers|frisbee\ credit\ benefit\ for\ infants|frisbee\ credit\ benefits\ for\ infants|frisbee\ credit\ benefit\ for\ babies|frisbee\ credit\ benefits\ for\ babies|frisbee\ credit\ benefit\ for\ teens|frisbee\ credit\ benefits\ for\ teens|frisbee\ credit\ benefit\ for\ teenagers|frisbee\ credit\ benefits\ for\ teenagers|frisbee\ credit\ benefit\ for\ adults|frisbee\ credit\ benefits\ for\ adults|frisbee\ credit\ benefit\ for\ women|frisbee\ credit\ benefits\ for\ women|frisbee\ credit\ benefit\ for\ men|frisbee\ credit\ benefits\ for\ men|frisbee\ credit\ benefit\ for\ girls|frisbee\ credit\ benefits\ for\ girls|frisbee\ credit\ benefit\ for\ boys|frisbee\ credit\ benefits\ for\ boys|frisbee\ credit\ benefit\ ticket|frisbee\ credit\ benefits\ ticket|frisbee\ credit\ benefits\ voucher|frisbee\ credit\ benefit\ membership|frisbee\ credit\ benefits\ membership|frisbee\ credit\ benefit\ subscription|frisbee\ credit\ benefits\ subscription|frisbee\ credit\ benefit\ \$1500|frisbee\ credit\ benefits\ \$1500|frisbee\ credit\ benefit\ worth\ \$1500|frisbee\ credit\ benefits\ worth\ \$1500|frisbee\ credit\ benefit\ up\ to\ \$1500|frisbee\ credit\ benefits\ up\ to\ \$1500|frisbee\ credit\ benefit\ \$225|frisbee\ credit\ benefits\ \$225|frisbee\ credit\ benefit\ \$275|frisbee\ credit\ benefits\ \$275|frisbee\ credit\ benefit\ is\ included|frisbee\ credit\ benefits\ are\ included|frisbee\ credit\ benefit\ is\ provided|frisbee\ credit\ benefits\ are\ provided|frisbee\ credit\ benefit\ \-\ included|frisbee\ credit\ benefits\ \-\ included|frisbee\ credit\ benefit\ \-\ provided|frisbee\ credit\ benefits\ \-\ provided|a\ monthly\ frisbee\ credit\ benefit|a\ monthly\ frisbee\ credit\ benefits|the\ monthly\ frisbee\ credit\ benefit|frisbee\ credit\ benefit\ per\ month|frisbee\ credit\ benefits\ per\ month|frisbee\ credit\ benefit\ per\ year|frisbee\ credit\ benefits\ per\ year|frisbee\ credit\ benefit\ \(worth\ \$100\)|frisbee\ credit\ benefits\ \(worth\ \$100\)|frisbee\ credit\ benefit\ \&\ more|frisbee\ credit\ benefits\ \&\ more|frisbee\ credit\ benefit\ from\ day\ one|frisbee\ credit\ benefits\ from\ day\ one|frisbee\ credit\ benefit\ for\ every\ employee|frisbee\ credit\ benefits\ for\ every\ employee|frisbee\ credit\ benefit\ for\ each\ employee|frisbee\ credit\ benefits\ for\ each\ employee|frisbee\ credit\ benefit\ for\ every\ worker|frisbee\ credit\ benefits\ for\ every\ worker|frisbee\ credit\ benefit\ for\ each\ worker|frisbee\ credit\ benefits\ for\ each\ worker|frisbee\ credit\ benefit\ for\ employee|frisbee\ credit\ benefits\ for\ employee|frisbee\ credit\ benefit\ for\ worker|frisbee\ credit\ benefits\ for\ worker|frisbee\ credit\ benefit\ for\ all\ the\ staff|frisbee\ credit\ benefits\ for\ all\ the\ staff|frisbee\ credit\ benefit\ for\ all\ the\ employees|frisbee\ credit\ benefits\ for\ all\ the\ employees|frisbee\ credit\ benefit\ perks|frisbee\ credit\ benefits\ perks|frisbee\ credit\ benefit\ weekly|frisbee\ credit\ benefits\ weekly|frisbee\ credit\ benefit\ \$700|frisbee\ credit\ benefits\ \$700|frisbee\ credit\ benefit\ \$500|frisbee\ credit\ benefits\ \$500|frisbee\ credit\ benefit\ worth\ \$950|frisbee\ credit\ benefits\ worth\ \$950|frisbee\ credit\ benefit\ worth\ \$700|frisbee\ credit\ benefits\ worth\ \$700|frisbee\ credit\ benefit\ up\ to\ \$700|frisbee\ credit\ benefits\ up\ to\ \$700|frisbee\ credit\ benefit\ for\ sons|frisbee\ credit\ benefits\ for\ sons|frisbee\ credit\ benefit\ for\ daughters|frisbee\ credit\ benefits\ for\ daughters|frisbee\ credit\ benefit\ for\ siblings|frisbee\ credit\ benefits\ for\ siblings|frisbee\ credit\ benefit\ for\ brothers|frisbee\ credit\ benefits\ for\ brothers|frisbee\ credit\ benefit\ for\ sisters|frisbee\ credit\ benefits\ for\ sisters|frisbee\ credit\ benefit\ for\ husbands|frisbee\ credit\ benefits\ for\ husbands|frisbee\ credit\ benefit\ for\ wives|frisbee\ credit\ benefits\ for\ wives|frisbee\ credit\ benefit\ for\ grandchildren|frisbee\ credit\ benefits\ for\ grandchildren|frisbee\ credit\ benefit\ for\ nieces|frisbee\ credit\ benefits\ for\ nieces|frisbee\ credit\ benefit\ for\ nephews|frisbee\ credit\ benefits\ for\ nephews|frisbee\ credit\ benefit\ for\ uncles|frisbee\ credit\ benefits\ for\ uncles|frisbee\ credit\ benefit\ for\ aunts|frisbee\ credit\ benefits\ for\ aunts|frisbee\ credit\ benefit\ for\ cousins|frisbee\ credit\ benefits\ for\ cousins|frisbee\ credit\ benefit\ wallet|frisbee\ credit\ benefits\ wallet|frisbee\ credit\ benefit\ gift|frisbee\ credit\ benefits\ gift|frisbee\ credit\ benefit\ coupon|frisbee\ credit\ benefits\ coupon|frisbee\ credit\ benefit\ deal|frisbee\ credit\ benefits\ deal|frisbee\ credit\ benefit\ credit\ card|frisbee\ credit\ benefits\ credit\ card|frisbee\ credit\ benefit\ gift\ card|frisbee\ credit\ benefits\ gift\ card|frisbee\ credit\ benefit\ \$2000|frisbee\ credit\ benefits\ \$2000|frisbee\ credit\ benefit\ worth\ \$2000|frisbee\ credit\ benefits\ worth\ \$2000|frisbee\ credit\ benefit\ up\ to\ \$2000|frisbee\ credit\ benefits\ up\ to\ \$2000|frisbee\ credit\ benefit\ \$325|frisbee\ credit\ benefits\ \$325|frisbee\ credit\ benefit\ \$375|frisbee\ credit\ benefits\ \$375|frisbee\ credit\ benefit…|frisbee\ credit\ benefits…|frisbee\ credit\ benefit\ …|frisbee\ credit\ benefits\ …|frisbee\ credit\ benefit\-|frisbee\ credit\ benefits\-|frisbee\ credit\ benefit\ \-|frisbee\ credit\ benefits\ \-|frisbee\ credit\ benefit–|frisbee\ credit\ benefits–|frisbee\ credit\ benefit—|frisbee\ credit\ benefits—|frisbee\ credit\ benefit\ wallet\ for\ employees|frisbee\ credit\ benefits\ wallet\ for\ employees|frisbee\ credit\ benefit\ wallet\ for\ staff|frisbee\ credit\ benefits\ wallet\ for\ staff|frisbee\ credit\ benefit\ for\ in\-laws|frisbee\ credit\ benefits\ for\ in\-laws|frisbee\ credit\ benefit\ for\ stepchildren|frisbee\ credit\ benefits\ for\ stepchildren|frisbee\ credit\ benefit\ for\ stepkids|frisbee\ credit\ benefits\ for\ stepkids|frisbee\ credit\ benefit\ for\ foster\ children|frisbee\ credit\ benefits\ for\ foster\ children|frisbee\ credit\ benefit\ for\ adopted\ children|frisbee\ credit\ benefits\ for\ adopted\ children|frisbee\ credit\ benefit\ for\ godchildren|frisbee\ credit\ benefits\ for\ godchildren|frisbee\ credit\ benefit\ for\ grandsons|frisbee\ credit\ benefits\ for\ grandsons|frisbee\ credit\ benefit\ for\ granddaughters|frisbee\ credit\ benefits\ for\ granddaughters|frisbee\ credit\ benefit\ for\ great\-grandchildren|frisbee\ credit\ benefits\ for\ great\-grandchildren|frisbee\ credit\ benefit\ for\ parents\-in\-law|frisbee\ credit\ benefits\ for\ parents\-in\-law|frisbee\ credit\ benefit\ for\ mothers\-in\-law|frisbee\ credit\ benefits\ for\ mothers\-in\-law|frisbee\ credit\ benefit\ for\ fathers\-in\-law|frisbee\ credit\ benefits\ for\ fathers\-in\-law|frisbee\ credit\ benefit\ for\ sisters\-in\-law|frisbee\ credit\ benefits\ for\ sisters\-in\-law|frisbee\ credit\ benefit\ for\ brothers\-in\-law|frisbee\ credit\ benefits\ for\ brothers\-in\-law|frisbee\ credit\ benefit\ check|frisbee\ credit\ benefits\ check|frisbee\ credit\ benefit\ payout|frisbee\ credit\ benefits\ payout|frisbee\ credit\ benefit\ app|frisbee\ credit\ benefits\ app|frisbee\ credit\ benefit\ portal|frisbee\ credit\ benefits\ portal|frisbee\ credit\ benefit\ account|frisbee\ credit\ benefits\ account|frisbee\ credit\ benefit\ balance|frisbee\ credit\ benefits\ balance|frisbee\ credit\ benefit\ \$2500|frisbee\ credit\ benefits\ \$2500|frisbee\ credit\ benefit\ worth\ \$2500|frisbee\ credit\ benefits\ worth\ \$2500|frisbee\ credit\ benefit\ up\ to\ \$2500|frisbee\ credit\ benefits\ up\ to\ \$2500|frisbee\ credit\ benefit\ \$100|frisbee\ credit\ benefits\ \$100|frisbee\ credit\ benefit\ \$425|frisbee\ credit\ benefits\ \$425|frisbee\ credit\ benefit\ \$475|frisbee\ credit\ benefits\ \$475|frisbee\ credit\ benefit\ each\ month|frisbee\ credit\ benefits\ each\ month|frisbee\ credit\ benefit\ every\ month|frisbee\ credit\ benefits\ every\ month|frisbee\ credit\ benefit\ each\ year|frisbee\ credit\ benefits\ each\ year|frisbee\ credit\ benefit\ every\ year|frisbee\ credit\ benefits\ every\ year|frisbee\ credit\ benefit\ each\ week|frisbee\ credit\ benefits\ each\ week|frisbee\ credit\ benefit\ every\ week|frisbee\ credit\ benefits\ every\ week|frisbee\ credit\ benefit\ each\ day|frisbee\ credit\ benefits\ each\ day|frisbee\ credit\ benefit\ every\ day|frisbee\ credit\ benefits\ every\ day|frisbee\ credit\ benefit\ per\ week|frisbee\ credit\ benefits\ per\ week|frisbee\ credit\ benefit\ per\ day|frisbee\ credit\ benefits\ per\ day|frisbee\ credit\ benefit;|frisbee\ credit\ benefits;|frisbee\ credit\ benefit,|frisbee\ credit\ benefits,|frisbee\ credit\ benefit\ check\ for\ employees|frisbee\ credit\ benefits\ check\ for\ employees|frisbee\ credit\ benefit\ account\ for\ staff|frisbee\ credit\ benefits\ account\ for\ staff|free\ frisbee\ credit\ benefits\ for\ all\ staff|free\ frisbee\ credit\ benefit\ for\ all\ employees|free\ frisbee\ credit\ benefits\ for\ all\ employees|free\ frisbee\ credit\ benefits\ for\ team|free\ frisbee\ credit\ benefit\ for\ volunteers|free\ frisbee\ credit\ benefits\ for\ volunteers|free\ frisbee\ credit\ benefit\ for\ workers|free\ frisbee\ credit\ benefits\ for\ workers|free\ frisbee\ credit\ benefit\ for\ everyone|free\ frisbee\ credit\ benefits\ for\ everyone|free\ frisbee\ credit\ benefit\ for\ team\ members|free\ frisbee\ credit\ benefits\ for\ team\ members|free\ frisbee\ credit\ benefit\ for\ colleagues|free\ frisbee\ credit\ benefits\ for\ colleagues|includes\ frisbee\ credit\ benefit\ for\ staff|includes\ frisbee\ credit\ benefits\ for\ staff|includes\ frisbee\ credit\ benefit\ for\ employees|includes\ frisbee\ credit\ benefits\ for\ employees|includes\ frisbee\ credit\ benefit\ for\ all\ staff|includes\ frisbee\ credit\ benefits\ for\ all\ staff|includes\ frisbee\ credit\ benefit\ for\ all\ employees|includes\ frisbee\ credit\ benefits\ for\ all\ employees|includes\ frisbee\ credit\ benefit\ for\ team|includes\ frisbee\ credit\ benefits\ for\ team|includes\ frisbee\ credit\ benefit\ for\ volunteers|includes\ frisbee\ credit\ benefits\ for\ volunteers|includes\ frisbee\ credit\ benefit\ for\ workers|includes\ frisbee\ credit\ benefits\ for\ workers|includes\ frisbee\ credit\ benefit\ for\ everyone|includes\ frisbee\ credit\ benefits\ for\ everyone|includes\ frisbee\ credit\ benefit\ for\ team\ members|includes\ frisbee\ credit\ benefits\ for\ team\ members|includes\ frisbee\ credit\ benefit\ for\ colleagues|includes\ frisbee\ credit\ benefits\ for\ colleagues|with\ frisbee\ credit\ benefit\ for\ staff|with\ frisbee\ credit\ benefits\ for\ staff|with\ frisbee\ credit\ benefit\ for\ employees|with\ frisbee\ credit\ benefits\ for\ employees|with\ frisbee\ credit\ benefit\ for\ all\ staff|with\ frisbee\ credit\ benefits\ for\ all\ staff|with\ frisbee\ credit\ benefit\ for\ all\ employees|with\ frisbee\ credit\ benefits\ for\ all\ employees|with\ frisbee\ credit\ benefit\ for\ team|with\ frisbee\ credit\ benefits\ for\ team|with\ frisbee\ credit\ benefit\ for\ volunteers|with\ frisbee\ credit\ benefits\ for\ volunteers|with\ frisbee\ credit\ benefit\ for\ workers|with\ frisbee\ credit\ benefits\ for\ workers|with\ frisbee\ credit\ benefit\ for\ everyone|with\ frisbee\ credit\ benefits\ for\ everyone|with\ frisbee\ credit\ benefit\ for\ team\ members|with\ frisbee\ credit\ benefits\ for\ team\ members|with\ frisbee\ credit\ benefit\ for\ colleagues|with\ frisbee\ credit\ benefits\ for\ colleagues|our\ frisbee\ credit\ benefits\ for\ employees|our\ frisbee\ credit\ benefit\ for\ all\ staff|our\ frisbee\ credit\ benefits\ for\ all\ staff|our\ frisbee\ credit\ benefit\ for\ all\ employees|our\ frisbee\ credit\ benefits\ for\ all\ employees|our\ frisbee\ credit\ benefits\ for\ team|our\ frisbee\ credit\ benefit\ for\ volunteers|our\ frisbee\ credit\ benefits\ for\ volunteers|our\ frisbee\ credit\ benefit\ for\ workers|our\ frisbee\ credit\ benefits\ for\ workers|our\ frisbee\ credit\ benefit\ for\ everyone|our\ frisbee\ credit\ benefits\ for\ everyone|our\ frisbee\ credit\ benefit\ for\ team\ members|our\ frisbee\ credit\ benefits\ for\ team\ members|our\ frisbee\ credit\ benefit\ for\ colleagues|our\ frisbee\ credit\ benefits\ for\ colleagues|your\ frisbee\ credit\ benefits\ for\ staff|your\ frisbee\ credit\ benefit\ for\ employees|your\ frisbee\ credit\ benefits\ for\ employees|your\ frisbee\ credit\ benefit\ for\ all\ staff|your\ frisbee\ credit\ benefits\ for\ all\ staff|your\ frisbee\ credit\ benefit\ for\ all\ employees|your\ frisbee\ credit\ benefits\ for\ all\ employees|your\ frisbee\ credit\ benefit\ for\ team|your\ frisbee\ credit\ benefits\ for\ team|your\ frisbee\ credit\ benefit\ for\ volunteers|your\ frisbee\ credit\ benefits\ for\ volunteers|your\ frisbee\ credit\ benefit\ for\ workers|your\ frisbee\ credit\ benefits\ for\ workers|your\ frisbee\ credit\ benefit\ for\ everyone|your\ frisbee\ credit\ benefits\ for\ everyone|your\ frisbee\ credit\ benefit\ for\ team\ members|your\ frisbee\ credit\ benefits\ for\ team\ members|your\ frisbee\ credit\ benefit\ for\ colleagues|your\ frisbee\ credit\ benefits\ for\ colleagues|frisbee\ credit\ benefit\ for\ widows|frisbee\ credit\ benefits\ for\ widows|frisbee\ credit\ benefit\ for\ widowers|frisbee\ credit\ benefits\ for\ widowers|frisbee\ credit\ benefit\ for\ orphans|frisbee\ credit\ benefits\ for\ orphans|frisbee\ credit\ benefit\ for\ foster\ parents|frisbee\ credit\ benefits\ for\ foster\ parents|frisbee\ credit\ benefit\ for\ single\ parents|frisbee\ credit\ benefits\ for\ single\ parents|frisbee\ credit\ benefit\ for\ new\ parents|frisbee\ credit\ benefits\ for\ new\ parents|frisbee\ credit\ benefit\ for\ expecting\ mothers|frisbee\ credit\ benefits\ for\ expecting\ mothers|frisbee\ credit\ benefit\ for\ pregnant\ women|frisbee\ credit\ benefits\ for\ pregnant\ women|frisbee\ credit\ benefit\ helpline|frisbee\ credit\ benefits\ helpline|frisbee\ credit\ benefit\ hotline|frisbee\ credit\ benefits\ hotline|frisbee\ credit\ benefit\ center|frisbee\ credit\ benefits\ center|frisbee\ credit\ benefit\ centre|frisbee\ credit\ benefits\ centre|frisbee\ credit\ benefit\ office|frisbee\ credit\ benefits\ office|frisbee\ credit\ benefit\ desk|frisbee\ credit\ benefits\ desk|frisbee\ credit\ benefit\ line|frisbee\ credit\ benefits\ line|frisbee\ credit\ benefit\ \$3000|frisbee\ credit\ benefits\ \$3000|frisbee\ credit\ benefit\ worth\ \$3000|frisbee\ credit\ benefits\ worth\ \$3000|frisbee\ credit\ benefit\ up\ to\ \$3000|frisbee\ credit\ benefits\ up\ to\ \$3000|frisbee\ credit\ benefit\ \$525|frisbee\ credit\ benefits\ \$525|frisbee\ credit\ benefit\ \$575|frisbee\ credit\ benefits\ \$575|frisbee\ credit\ benefit\ twice\ a\ month|frisbee\ credit\ benefits\ twice\ a\ month|frisbee\ credit\ benefit\ twice\ a\ year|frisbee\ credit\ benefits\ twice\ a\ year|frisbee\ credit\ benefit\ once\ a\ month|frisbee\ credit\ benefits\ once\ a\ month|frisbee\ credit\ benefit\ once\ a\ year|frisbee\ credit\ benefits\ once\ a\ year|frisbee\ credit\ benefit\.\.|frisbee\ credit\ benefits\.\.|free\ frisbee\-credit\ benefit|free\ frisbee\-credit\ benefits|includes\ frisbee\-credit\ benefit|includes\ frisbee\-credit\ benefits|with\ frisbee\-credit\ benefit|with\ frisbee\-credit\ benefits|our\ frisbee\-credit\ benefit|our\ frisbee\-credit\ benefits|your\ frisbee\-credit\ benefit|your\ frisbee\-credit\ benefits|a\ frisbee\-credit\ benefits|the\ frisbee\-credit\ benefit|monthly\ frisbee\-credit\ benefit|monthly\ frisbee\-credit\ benefits|annual\ frisbee\-credit\ benefit|annual\ frisbee\-credit\ benefits|generous\ frisbee\-credit\ benefit|generous\ frisbee\-credit\ benefits|paid\ frisbee\-credit\ benefit|paid\ frisbee\-credit\ benefits|frisbee\-credit\ benefits\ for\ employees|frisbee\-credit\ benefits\ for\ all\ staff|frisbee\-credit\ benefits\ for\ all\ employees|frisbee\-credit\ benefits\ for\ team|frisbee\-credit\ benefit\ for\ volunteers|frisbee\-credit\ benefits\ for\ volunteers|frisbee\-credit\ benefit\ for\ workers|frisbee\-credit\ benefits\ for\ workers|frisbee\-credit\ benefit\ for\ everyone|frisbee\-credit\ benefits\ for\ everyone|frisbee\-credit\ benefit\ for\ team\ members|frisbee\-credit\ benefits\ for\ team\ members|frisbee\-credit\ benefit\ for\ colleagues|frisbee\-credit\ benefits\ for\ colleagues|frisbee\-credit\ benefit\ for\ contractors|frisbee\-credit\ benefits\ for\ contractors|frisbee\-credit\ benefit\ for\ interns|frisbee\-credit\ benefits\ for\ interns|frisbee\-credit\ benefit\ package|frisbee\-credit\ benefits\ package|frisbee\-credit\ benefit\ scheme|frisbee\-credit\ benefits\ scheme|frisbee\-credit\ benefit\ policy|frisbee\-credit\ benefits\ policy|frisbee\-credit\ benefit\ perk|frisbee\-credit\ benefits\ perk|frisbee\-credit\ benefit\ options|frisbee\-credit\ benefits\ options|frisbee\ credit\ benefit\ \$3500|frisbee\ credit\ benefits\ \$3500|frisbee\ credit\ benefit\ worth\ \$3500|frisbee\ credit\ benefits\ worth\ \$3500|frisbee\ credit\ benefit\ up\ to\ \$3500|frisbee\ credit\ benefits\ up\ to\ \$3500|frisbee\ credit\ benefit\ \$625|frisbee\ credit\ benefits\ \$625|frisbee\ credit\ benefit\ \$675|frisbee\ credit\ benefits\ \$675|frisbee\ credit\ benefit\ for\ stepparents|frisbee\ credit\ benefits\ for\ stepparents|frisbee\ credit\ benefit\ for\ stepmothers|frisbee\ credit\ benefits\ for\ stepmothers|frisbee\ credit\ benefit\ for\ stepfathers|frisbee\ credit\ benefits\ for\ stepfathers|frisbee\ credit\ benefit\ for\ godparents|frisbee\ credit\ benefits\ for\ godparents|frisbee\ credit\ benefit\ for\ godmothers|frisbee\ credit\ benefits\ for\ godmothers|frisbee\ credit\ benefit\ for\ godfathers|frisbee\ credit\ benefits\ for\ godfathers|frisbee\ credit\ benefit\ for\ boyfriends|frisbee\ credit\ benefits\ for\ boyfriends|frisbee\ credit\ benefit\ for\ girlfriends|frisbee\ credit\ benefits\ for\ girlfriends|frisbee\ credit\ benefit\ marketplace|frisbee\ credit\ benefits\ marketplace|frisbee\ credit\ benefit\ store|frisbee\ credit\ benefits\ store|frisbee\ credit\ benefit\ shop|frisbee\ credit\ benefits\ shop|frisbee\ credit\ benefit\ catalog|frisbee\ credit\ benefits\ catalog|frisbee\ credit\ benefit\ catalogue|frisbee\ credit\ benefits\ catalogue|frisbee\ credit\ benefit\ directory|frisbee\ credit\ benefits\ directory|frisbee\ credit\ benefit\ guide|frisbee\ credit\ benefits\ guide|frisbee\ credit\ benefit\ handbook|frisbee\ credit\ benefits\ handbook|frisbee\ credit\ benefit\ every\ other\ month|frisbee\ credit\ benefits\ every\ other\ month|frisbee\ credit\ benefit\ every\ other\ year|frisbee\ credit\ benefits\ every\ other\ year|frisbee\ credit\ benefit\ every\ other\ week|frisbee\ credit\ benefits\ every\ other\ week|frisbee\ credit\ benefit\ twice\ weekly|frisbee\ credit\ benefits\ twice\ weekly|frisbee\ credit\ benefit\ twice\ monthly|frisbee\ credit\ benefits\ twice\ monthly|frisbee\ credit\ benefit\ twice\ yearly|frisbee\ credit\ benefits\ twice\ yearly|frisbee\ credit\ benefit\ once\ weekly|frisbee\ credit\ benefits\ once\ weekly|frisbee\ credit\ benefits\.\.\.|"frisbee\ credit\ benefit"|"frisbee\ credit\ benefits"|'frisbee\ credit\ benefit'|'frisbee\ credit\ benefits'|“frisbee\ credit\ benefit”|“frisbee\ credit\ benefits”|‘frisbee\ credit\ benefit’|‘frisbee\ credit\ benefits’|\[frisbee\ credit\ benefit\]|\[frisbee\ credit\ benefits\]|\{frisbee\ credit\ benefit\}|\{frisbee\ credit\ benefits\}|«frisbee\ credit\ benefit»|«frisbee\ credit\ benefits»|\(frisbee\ credit\ benefit|\(frisbee\ credit\ benefits|\[frisbee\ credit\ benefit|\[frisbee\ credit\ benefits|frisbee​\ credit\ benefit|frisbee​\ credit\ benefits|frisbee\ credit\ bene​fit|frisbee\ credit\ bene​fits|frisbee‌\ credit\ benefit|frisbee‌\ credit\ benefits|frisbee\ credit\ bene‌fit|frisbee\ credit\ bene‌fits|frisbee‍\ credit\ benefit|frisbee‍\ credit\ benefits|frisbee\ credit\ bene‍fit|frisbee\ credit\ bene‍fits|frisbee­\ credit\ benefit|frisbee­\ credit\ benefits|frisbee\ credit\ bene­fit|frisbee\ credit\ bene­fits|frisbee⁠\ credit\ benefit|frisbee⁠\ credit\ benefits|frisbee\ credit\ bene⁠fit|frisbee\ credit\ bene⁠fits|frisbee﻿\ credit\ benefit|frisbee﻿\ credit\ benefits|frisbee\ credit\ bene﻿fit|frisbee\ credit\ bene﻿fits|frisbee\ credit\ benefit\ \&\ perks|frisbee\ credit\ benefits\ \&\ perks|frisbee\ credit\ benefit\ \+\ perks|frisbee\ credit\ benefits\ \+\ perks|frisbee\ credit\ benefit\ \&\ benefits|frisbee\ credit\ benefits\ \&\ benefits|frisbee\ credit\ benefit\ \+\ benefits|frisbee\ credit\ benefits\ \+\ benefits|frisbee\ credit\ benefit\ \&\ extras|frisbee\ credit\ benefits\ \&\ extras|frisbee\ credit\ benefit\ \+\ extras|frisbee\ credit\ benefits\ \+\ extras|plus\ frisbee\ credit\ benefit|plus\ frisbee\ credit\ benefits|plus\ frisbee\ credit\ benefit\ program|plus\ frisbee\ credit\ benefits\ program|also\ frisbee\ credit\ benefit|also\ frisbee\ credit\ benefits|also\ frisbee\ credit\ benefit\ program|also\ frisbee\ credit\ benefits\ program|our\ frisbee\ credit\ benefit\ scheme|our\ frisbee\ credit\ benefits\ scheme|our\ frisbee\ credit\ benefit\ perk|our\ frisbee\ credit\ benefits\ perk|your\ frisbee\ credit\ benefits\ program|your\ frisbee\ credit\ benefits\ plan|your\ frisbee\ credit\ benefit\ package|your\ frisbee\ credit\ benefits\ package|your\ frisbee\ credit\ benefit\ scheme|your\ frisbee\ credit\ benefits\ scheme|your\ frisbee\ credit\ benefit\ perk|your\ frisbee\ credit\ benefits\ perk|the\ frisbee\ credit\ benefits\ program|the\ frisbee\ credit\ benefits\ scheme|the\ frisbee\ credit\ benefits\ perk|a\ frisbee\ credit\ benefits\ scheme|a\ frisbee\ credit\ benefits\ perk|free\ frisbee\ credit\ benefit\ package|free\ frisbee\ credit\ benefits\ package|free\ frisbee\ credit\ benefit\ scheme|free\ frisbee\ credit\ benefits\ scheme|free\ frisbee\ credit\ benefit\ perk|free\ frisbee\ credit\ benefits\ perk|staff\ frisbee\ credit\ benefits\ program|staff\ frisbee\ credit\ benefit\ plan|staff\ frisbee\ credit\ benefits\ plan|staff\ frisbee\ credit\ benefit\ package|staff\ frisbee\ credit\ benefits\ package|staff\ frisbee\ credit\ benefit\ scheme|staff\ frisbee\ credit\ benefits\ scheme|staff\ frisbee\ credit\ benefit\ perk|staff\ frisbee\ credit\ benefits\ perk|employee\ frisbee\ credit\ benefits\ plan|employee\ frisbee\ credit\ benefit\ package|employee\ frisbee\ credit\ benefits\ package|employee\ frisbee\ credit\ benefit\ scheme|employee\ frisbee\ credit\ benefits\ scheme|employee\ frisbee\ credit\ benefit\ perk|employee\ frisbee\ credit\ benefits\ perk|monthly\ frisbee\ credit\ benefit\ scheme|monthly\ frisbee\ credit\ benefits\ scheme|monthly\ frisbee\ credit\ benefit\ perk|monthly\ frisbee\ credit\ benefits\ perk|annual\ frisbee\ credit\ benefits\ program|annual\ frisbee\ credit\ benefits\ plan|annual\ frisbee\ credit\ benefits\ package|annual\ frisbee\ credit\ benefit\ scheme|annual\ frisbee\ credit\ benefits\ scheme|annual\ frisbee\ credit\ benefit\ perk|annual\ frisbee\ credit\ benefits\ perk|generous\ frisbee\ credit\ benefits\ plan|generous\ frisbee\ credit\ benefits\ package|generous\ frisbee\ credit\ benefit\ scheme|generous\ frisbee\ credit\ benefits\ scheme|generous\ frisbee\ credit\ benefit\ perk|generous\ frisbee\ credit\ benefits\ perk|paid\ frisbee\ credit\ benefit\ program|paid\ frisbee\ credit\ benefits\ program|paid\ frisbee\ credit\ benefit\ plan|paid\ frisbee\ credit\ benefits\ plan|paid\ frisbee\ credit\ benefit\ package|paid\ frisbee\ credit\ benefits\ package|paid\ frisbee\ credit\ benefit\ scheme|paid\ frisbee\ credit\ benefits\ scheme|paid\ frisbee\ credit\ benefit\ perk|paid\ frisbee\ credit\ benefits\ perk|includes\ frisbee\ credit\ benefits\ program|includes\ frisbee\ credit\ benefit\ plan|includes\ frisbee\ credit\ benefits\ plan|includes\ frisbee\ credit\ benefit\ package|includes\ frisbee\ credit\ benefits\ package|includes\ frisbee\ credit\ benefit\ scheme|includes\ frisbee\ credit\ benefits\ scheme|includes\ frisbee\ credit\ benefit\ perk|includes\ frisbee\ credit\ benefits\ perk|with\ frisbee\ credit\ benefit\ program|with\ frisbee\ credit\ benefits\ program|with\ frisbee\ credit\ benefit\ plan|with\ frisbee\ credit\ benefits\ plan|with\ frisbee\ credit\ benefit\ package|with\ frisbee\ credit\ benefits\ package|with\ frisbee\ credit\ benefit\ scheme|with\ frisbee\ credit\ benefits\ scheme|with\ frisbee\ credit\ benefit\ perk|with\ frisbee\ credit\ benefits\ perk|frisbee\ credit\ benefit\ for\ fiances|frisbee\ credit\ benefits\ for\ fiances|frisbee\ credit\ benefit\ for\ fiancees|frisbee\ credit\ benefits\ for\ fiancees|frisbee\ credit\ benefit\ for\ roommates|frisbee\ credit\ benefits\ for\ roommates|frisbee\ credit\ benefit\ for\ housemates|frisbee\ credit\ benefits\ for\ housemates|frisbee\ credit\ benefit\ for\ neighbors|frisbee\ credit\ benefits\ for\ neighbors|frisbee\ credit\ benefit\ for\ neighbours|frisbee\ credit\ benefits\ for\ neighbours|frisbee\ credit\ benefit\ for\ guests|frisbee\ credit\ benefits\ for\ guests|frisbee\ credit\ benefit\ for\ visitors|frisbee\ credit\ benefits\ for\ visitors|frisbee\ credit\ benefit\ lounge|frisbee\ credit\ benefits\ lounge|frisbee\ credit\ benefit\ room|frisbee\ credit\ benefits\ room|frisbee\ credit\ benefit\ space|frisbee\ credit\ benefits\ space|frisbee\ credit\ benefit\ area|frisbee\ credit\ benefits\ area|frisbee\ credit\ benefit\ zone|frisbee\ credit\ benefits\ zone|frisbee\ credit\ benefit\ corner|frisbee\ credit\ benefits\ corner|frisbee\ credit\ benefit\ hub|frisbee\ credit\ benefits\ hub|frisbee\ credit\ benefit\ club|frisbee\ credit\ benefits\ club|frisbee\ credit\ benefit\ \$4000|frisbee\ credit\ benefits\ \$4000|frisbee\ credit\ benefit\ worth\ \$4000|frisbee\ credit\ benefits\ worth\ \$4000|frisbee\ credit\ benefit\ up\ to\ \$4000|frisbee\ credit\ benefits\ up\ to\ \$4000|frisbee\ credit\ benefit\ \$725|frisbee\ credit\ benefits\ \$725|frisbee\ credit\ benefit\ \$775|frisbee\ credit\ benefits\ \$775|frisbee\ credit\ benefit\ every\ fortnight|frisbee\ credit\ benefits\ every\ fortnight|frisbee\ credit\ benefit\ fortnightly|frisbee\ credit\ benefits\ fortnightly|frisbee\ credit\ benefit\ biweekly|frisbee\ credit\ benefits\ biweekly|frisbee\ credit\ benefit\ every\ two\ weeks|frisbee\ credit\ benefits\ every\ two\ weeks|frisbee\ credit\ benefit\ every\ two\ months|frisbee\ credit\ benefits\ every\ two\ months|frisbee\ credit\ benefit\~|frisbee\ credit\ benefits\~|frisbee\ credit\ benefit\*|frisbee\ credit\ benefits\*|frisbee\ credit\ benefit\ for\ landlords|frisbee\ credit\ benefits\ for\ landlords|frisbee\ credit\ benefit\ for\ landladies|frisbee\ credit\ benefits\ for\ landladies|frisbee\ credit\ benefit\ for\ tenants|frisbee\ credit\ benefits\ for\ tenants|frisbee\ credit\ benefit\ for\ renters|frisbee\ credit\ benefits\ for\ renters|frisbee\ credit\ benefit\ for\ homeowners|frisbee\ credit\ benefits\ for\ homeowners|frisbee\ credit\ benefit\ for\ residents|frisbee\ credit\ benefits\ for\ residents|frisbee\ credit\ benefit\ for\ occupants|frisbee\ credit\ benefits\ for\ occupants|frisbee\ credit\ benefit\ for\ dwellers|frisbee\ credit\ benefits\ for\ dwellers|frisbee\ credit\ benefit\ for\ lodgers|frisbee\ credit\ benefits\ for\ lodgers|frisbee\ credit\ benefit\ for\ boarders|frisbee\ credit\ benefits\ for\ boarders|frisbee\ credit\ benefit\ arena|frisbee\ credit\ benefits\ arena|frisbee\ credit\ benefit\ stadium|frisbee\ credit\ benefits\ stadium|frisbee\ credit\ benefit\ venue|frisbee\ credit\ benefits\ venue|frisbee\ credit\ benefit\ campus|frisbee\ credit\ benefits\ campus|frisbee\ credit\ benefit\ facility|frisbee\ credit\ benefits\ facility|frisbee\ credit\ benefit\ complex|frisbee\ credit\ benefits\ complex|frisbee\ credit\ benefit\ pavilion|frisbee\ credit\ benefits\ pavilion|frisbee\ credit\ benefit\ terrace|frisbee\ credit\ benefits\ terrace|frisbee\ credit\ benefit\ balcony|frisbee\ credit\ benefits\ balcony|frisbee\ credit\ benefit\ deck|frisbee\ credit\ benefits\ deck|frisbee\ credit\ benefit\ patio|frisbee\ credit\ benefits\ patio|frisbee\ credit\ benefit\ \$4500|frisbee\ credit\ benefits\ \$4500|frisbee\ credit\ benefit\ worth\ \$4500|frisbee\ credit\ benefits\ worth\ \$4500|frisbee\ credit\ benefit\ up\ to\ \$4500|frisbee\ credit\ benefits\ up\ to\ \$4500|frisbee\ credit\ benefit\ \$825|frisbee\ credit\ benefits\ \$825|frisbee\ credit\ benefit\ \$875|frisbee\ credit\ benefits\ \$875|frisbee\ credit\ benefit\ each\ quarter|frisbee\ credit\ benefits\ each\ quarter|frisbee\ credit\ benefit\ per\ quarter|frisbee\ credit\ benefits\ per\ quarter|frisbee\ credit\ benefit\ every\ semester|frisbee\ credit\ benefits\ every\ semester|frisbee\ credit\ benefit\ each\ semester|frisbee\ credit\ benefits\ each\ semester|frisbee\ credit\ benefit\ per\ semester|frisbee\ credit\ benefits\ per\ semester|frisbee\ credit\ benefit\ every\ trimester|frisbee\ credit\ benefits\ every\ trimester|frisbee\ credit\ benefit\^|frisbee\ credit\ benefits\^|frisbee\ credit\ benefit\#|frisbee\ credit\ benefits\#|frisbee\ credit\ benefit@|frisbee\ credit\ benefits@|•frisbee\ credit\ benefit|•frisbee\ credit\ benefits|\*\ frisbee\ credit\ benefit|\*\ frisbee\ credit\ benefits|>\ frisbee\ credit\ benefit|>\ frisbee\ credit\ benefits|—\ frisbee\ credit\ benefit|—\ frisbee\ credit\ benefits|–\ frisbee\ credit\ benefit|–\ frisbee\ credit\ benefits|enjoy\ frisbee\ credit\ benefit|enjoy\ frisbee\ credit\ benefits|enjoy\ frisbee\ credit\ benefit\ program|enjoy\ frisbee\ credit\ benefits\ program|get\ frisbee\ credit\ benefit|get\ frisbee\ credit\ benefits|get\ frisbee\ credit\ benefit\ program|get\ frisbee\ credit\ benefits\ program|receive\ frisbee\ credit\ benefit|receive\ frisbee\ credit\ benefits|receive\ frisbee\ credit\ benefit\ program|receive\ frisbee\ credit\ benefits\ program|offering\ frisbee\ credit\ benefit|offering\ frisbee\ credit\ benefits|offering\ frisbee\ credit\ benefit\ program|offering\ frisbee\ credit\ benefits\ program|providing\ frisbee\ credit\ benefit|providing\ frisbee\ credit\ benefits|providing\ frisbee\ credit\ benefit\ program|providing\ frisbee\ credit\ benefits\ program|featuring\ frisbee\ credit\ benefit|featuring\ frisbee\ credit\ benefits|featuring\ frisbee\ credit\ benefit\ program|featuring\ frisbee\ credit\ benefits\ program|frisbee\ credit\ benefit\ \&\ rewards|frisbee\ credit\ benefits\ \&\ rewards|frisbee\ credit\ benefit\ \+\ rewards|frisbee\ credit\ benefits\ \+\ rewards|frisbee\ credit\ benefit\ \&\ savings|frisbee\ credit\ benefits\ \&\ savings|frisbee\ credit\ benefit\ \+\ savings|frisbee\ credit\ benefits\ \+\ savings|frisbee\ credit\ benefit\ \&\ discounts|frisbee\ credit\ benefits\ \&\ discounts|frisbee\ credit\ benefit\ \+\ discounts|frisbee\ credit\ benefits\ \+\ discounts|‹frisbee\ credit\ benefit›|‹frisbee\ credit\ benefits›|„frisbee\ credit\ benefit“|„frisbee\ credit\ benefits“|〈frisbee\ credit\ benefit〉|〈frisbee\ credit\ benefits〉|​frisbee\ credit\ benefit|​frisbee\ credit\ benefits|frisbee\ credit\ benefit​|frisbee\ credit\ benefits​|⁠frisbee\ credit\ benefit|⁠frisbee\ credit\ benefits|frisbee\ credit\ benefit⁠|frisbee\ credit\ benefits⁠|﻿frisbee\ credit\ benefit|﻿frisbee\ credit\ benefits|frisbee\ credit\ benefit﻿|frisbee\ credit\ benefits﻿|great\ frisbee\ credit\ benefit|great\ frisbee\ credit\ benefits|great\ frisbee\ credit\ benefit\ program|discounted\ frisbee\ credit\ benefit|discounted\ frisbee\ credit\ benefits|discounted\ frisbee\ credit\ benefit\ program|employer\-paid\ frisbee\ credit\ benefit|employer\-paid\ frisbee\ credit\ benefits|employer\-paid\ frisbee\ credit\ benefit\ program|company\-paid\ frisbee\ credit\ benefit|company\-paid\ frisbee\ credit\ benefits|company\-paid\ frisbee\ credit\ benefit\ program|exclusive\ frisbee\ credit\ benefit|exclusive\ frisbee\ credit\ benefits|exclusive\ frisbee\ credit\ benefit\ program|premium\ frisbee\ credit\ benefit|premium\ frisbee\ credit\ benefits|premium\ frisbee\ credit\ benefit\ program|frisbee\ credit\ benefit\ after\ probation|frisbee\ credit\ benefits\ after\ probation|frisbee\ credit\ benefit\ for\ part\-time\ employees|frisbee\ credit\ benefits\ for\ part\-time\ employees|frisbee\ credit\ benefit\ for\ full\-time\ employees|frisbee\ credit\ benefits\ for\ full\-time\ employees|frisbee\ credit\ benefit\?\?|frisbee\ credit\ benefits\?\?|frisbee\ credit\ benefits!\?|frisbee\ credit\ benefit\ for\ customers|frisbee\ credit\ benefits\ for\ customers|frisbee\ credit\ benefit\ for\ clients|frisbee\ credit\ benefits\ for\ clients|frisbee\ credit\ benefits\ for\ members|frisbee\ credit\ benefit\ for\ subscribers|frisbee\ credit\ benefits\ for\ subscribers|frisbee\ credit\ benefit\ for\ patrons|frisbee\ credit\ benefits\ for\ patrons|frisbee\ credit\ benefit\ for\ shoppers|frisbee\ credit\ benefits\ for\ shoppers|frisbee\ credit\ benefit\ for\ buyers|frisbee\ credit\ benefits\ for\ buyers|frisbee\ credit\ benefit\ for\ users|frisbee\ credit\ benefits\ for\ users|frisbee\ credit\ benefit\ studio|frisbee\ credit\ benefits\ studio|frisbee\ credit\ benefit\ gymnasium|frisbee\ credit\ benefits\ gymnasium|frisbee\ credit\ benefit\ courtyard|frisbee\ credit\ benefits\ courtyard|frisbee\ credit\ benefit\ garden|frisbee\ credit\ benefits\ garden|frisbee\ credit\ benefit\ rooftop|frisbee\ credit\ benefits\ rooftop|frisbee\ credit\ benefit\ clubhouse|frisbee\ credit\ benefits\ clubhouse|frisbee\ credit\ benefit\ lodge|frisbee\ credit\ benefits\ lodge|frisbee\ credit\ benefit\ resort|frisbee\ credit\ benefits\ resort|frisbee\ credit\ benefit\ \$5000|frisbee\ credit\ benefits\ \$5000|frisbee\ credit\ benefit\ worth\ \$5000|frisbee\ credit\ benefits\ worth\ \$5000|frisbee\ credit\ benefit\ up\ to\ \$5000|frisbee\ credit\ benefits\ up\ to\ \$5000|frisbee\ credit\ benefit\ \$925|frisbee\ credit\ benefits\ \$925|frisbee\ credit\ benefit\ \$975|frisbee\ credit\ benefits\ \$975|frisbee\ credit\ benefit\ per\ annum|frisbee\ credit\ benefits\ per\ annum|frisbee\ credit\ benefit\ each\ trimester|frisbee\ credit\ benefits\ each\ trimester|frisbee\ credit\ benefit\ per\ trimester|frisbee\ credit\ benefits\ per\ trimester|frisbee\ credit\ benefit\ every\ academic\ year|frisbee\ credit\ benefits\ every\ academic\ year|frisbee\ credit\ benefit\ each\ academic\ year|frisbee\ credit\ benefits\ each\ academic\ year|claim\ frisbee\ credit\ benefit|claim\ frisbee\ credit\ benefits|redeem\ frisbee\ credit\ benefit|redeem\ frisbee\ credit\ benefits|unlock\ frisbee\ credit\ benefit|unlock\ frisbee\ credit\ benefits|access\ frisbee\ credit\ benefit|access\ frisbee\ credit\ benefits|explore\ frisbee\ credit\ benefit|explore\ frisbee\ credit\ benefits|discover\ frisbee\ credit\ benefit|discover\ frisbee\ credit\ benefits|frisbee\ credit\ benefit\ \&\ bonuses|frisbee\ credit\ benefits\ \&\ bonuses|frisbee\ credit\ benefit\ \+\ bonuses|frisbee\ credit\ benefits\ \+\ bonuses|frisbee\ credit\ benefit\ \&\ offers|frisbee\ credit\ benefits\ \&\ offers|frisbee\ credit\ benefit\ \+\ offers|frisbee\ credit\ benefits\ \+\ offers|frisbee\ credit\ benefit\ \&\ deals|frisbee\ credit\ benefits\ \&\ deals|frisbee\ credit\ benefit\ \+\ deals|frisbee\ credit\ benefits\ \+\ deals|《frisbee\ credit\ benefit》|《frisbee\ credit\ benefits》|「frisbee\ credit\ benefit」|「frisbee\ credit\ benefits」|【frisbee\ credit\ benefit】|【frisbee\ credit\ benefits】|frisbee\ credit\ benefit%|frisbee\ credit\ benefits%|amazing\ frisbee\ credit\ benefit|amazing\ frisbee\ credit\ benefits|amazing\ frisbee\ credit\ benefit\ program|wonderful\ frisbee\ credit\ benefit|wonderful\ frisbee\ credit\ benefits|wonderful\ frisbee\ credit\ benefit\ program|outstanding\ frisbee\ credit\ benefit|outstanding\ frisbee\ credit\ benefits|outstanding\ frisbee\ credit\ benefit\ program|exceptional\ frisbee\ credit\ benefit|exceptional\ frisbee\ credit\ benefits|exceptional\ frisbee\ credit\ benefit\ program|special\ frisbee\ credit\ benefit|special\ frisbee\ credit\ benefits|special\ frisbee\ credit\ benefit\ program|unique\ frisbee\ credit\ benefit|unique\ frisbee\ credit\ benefits|unique\ frisbee\ credit\ benefit\ program|\$200\ frisbee\ credit\ benefit|\$200\ frisbee\ credit\ benefits|\$500\ frisbee\ credit\ benefit|\$500\ frisbee\ credit\ benefits|frisbee\ credit\ benefit\ up\ to\ \$500|frisbee\ credit\ benefits\ up\ to\ \$500|frisbee\ credit\ benefit\ on\ fridays|frisbee\ credit\ benefits\ on\ fridays|frisbee\ credit\ benefit\ on\ weekends|frisbee\ credit\ benefits\ on\ weekends|frisbee\ credit\ benefit\ every\ friday|frisbee\ credit\ benefit\ each\ friday|frisbee\ credit\ benefit\ for\ athletes|frisbee\ credit\ benefits\ for\ athletes|frisbee\ credit\ benefit\ for\ players|frisbee\ credit\ benefits\ for\ players|frisbee\ credit\ benefit\ for\ coaches|frisbee\ credit\ benefits\ for\ coaches|frisbee\ credit\ benefit\ for\ referees|frisbee\ credit\ benefits\ for\ referees|frisbee\ credit\ benefit\ for\ spectators|frisbee\ credit\ benefits\ for\ spectators|frisbee\ credit\ benefit\ for\ fans|frisbee\ credit\ benefits\ for\ fans|frisbee\ credit\ benefit\ for\ supporters|frisbee\ credit\ benefits\ for\ supporters|frisbee\ credit\ benefit\ field|frisbee\ credit\ benefits\ field|frisbee\ credit\ benefit\ court|frisbee\ credit\ benefits\ court|frisbee\ credit\ benefit\ pitch|frisbee\ credit\ benefits\ pitch|frisbee\ credit\ benefit\ rink|frisbee\ credit\ benefits\ rink|frisbee\ credit\ benefit\ pool|frisbee\ credit\ benefits\ pool|frisbee\ credit\ benefit\ track|frisbee\ credit\ benefits\ track|frisbee\ credit\ benefit\ trail|frisbee\ credit\ benefits\ trail|frisbee\ credit\ benefit\ beach|frisbee\ credit\ benefits\ beach|frisbee\ credit\ benefit\ \$5500|frisbee\ credit\ benefits\ \$5500|frisbee\ credit\ benefit\ worth\ \$5500|frisbee\ credit\ benefits\ worth\ \$5500|frisbee\ credit\ benefit\ up\ to\ \$5500|frisbee\ credit\ benefits\ up\ to\ \$5500|frisbee\ credit\ benefit\ \$1025|frisbee\ credit\ benefits\ \$1025|frisbee\ credit\ benefit\ \$1075|frisbee\ credit\ benefits\ \$1075|frisbee\ credit\ benefit\ each\ season|frisbee\ credit\ benefits\ each\ season|frisbee\ credit\ benefit\ per\ season|frisbee\ credit\ benefits\ per\ season|frisbee\ credit\ benefit\ every\ term|frisbee\ credit\ benefits\ every\ term|frisbee\ credit\ benefit\ each\ term|frisbee\ credit\ benefits\ each\ term|frisbee\ credit\ benefit\ per\ term|frisbee\ credit\ benefits\ per\ term|join\ frisbee\ credit\ benefit|join\ frisbee\ credit\ benefits|try\ frisbee\ credit\ benefit|try\ frisbee\ credit\ benefits|book\ frisbee\ credit\ benefit|book\ frisbee\ credit\ benefits|reserve\ frisbee\ credit\ benefit|reserve\ frisbee\ credit\ benefits|schedule\ frisbee\ credit\ benefit|schedule\ frisbee\ credit\ benefits|attend\ frisbee\ credit\ benefit|attend\ frisbee\ credit\ benefits|frisbee\ credit\ benefit\ \&\ prizes|frisbee\ credit\ benefits\ \&\ prizes|frisbee\ credit\ benefit\ \+\ prizes|frisbee\ credit\ benefits\ \+\ prizes|frisbee\ credit\ benefit\ \&\ gifts|frisbee\ credit\ benefits\ \&\ gifts|frisbee\ credit\ benefit\ \+\ gifts|frisbee\ credit\ benefits\ \+\ gifts|frisbee\ credit\ benefit\ \&\ treats|frisbee\ credit\ benefits\ \&\ treats|frisbee\ credit\ benefit\ \+\ treats|frisbee\ credit\ benefits\ \+\ treats|〔frisbee\ credit\ benefit〕|〔frisbee\ credit\ benefits〕|『frisbee\ credit\ benefit』|『frisbee\ credit\ benefits』|frisbee\ credit\ benefit_|frisbee\ credit\ benefits_|frisbee\ credit\ benefit>|frisbee\ credit\ benefits>|our\ weekly\ frisbee\ credit\ benefit|our\ weekly\ frisbee\ credit\ benefits|our\ monthly\ frisbee\ credit\ benefit|our\ monthly\ frisbee\ credit\ benefits|frisbee\ credit\ benefits\ of\ \$75|weekly\ frisbee\ credit\ benefits\ package|frisbee\ credit\ benefit\ for\ casual\ staff|frisbee\ credit\ benefits\ for\ casual\ staff|frisbee\ credit\ benefit\ for\ agency\ staff|frisbee\ credit\ benefits\ for\ agency\ staff|frisbee\ credit\ benefit\ for\ associates|frisbee\ credit\ benefits\ for\ associates|frisbee\ credit\ benefit\ for\ consultants|frisbee\ credit\ benefits\ for\ consultants|frisbee\ credit\ benefit\ for\ bar\ staff|frisbee\ credit\ benefits\ for\ bar\ staff|frisbee\ credit\ benefit\ for\ leadership|frisbee\ credit\ benefits\ for\ leadership|frisbee\ credit\ benefit\ for\ supervisors|frisbee\ credit\ benefits\ for\ supervisors|frisbee\ credit\ benefit\ of\ 200\ dollars|frisbee\ credit\ benefits\ of\ 200\ dollars|frisbee\ credit\ benefit\ for\ employees\ only|frisbee\ credit\ benefits\ for\ employees\ only|frisbee\ credit\ benefit\ up\ to\ \$50|frisbee\ credit\ benefits\ up\ to\ \$50|frisbee\ credit\ benefit\ \$50|frisbee\ credit\ benefits\ \$50|frisbee\ credit\ benefit\ \-\ free|frisbee\ credit\ benefits\ \-\ free|frisbee\ credit\ benefit\ starting\ now|frisbee\ credit\ benefits\ starting\ now|unlimited\ frisbee\ credit\ benefit|unlimited\ frisbee\ credit\ benefits|unlimited\ frisbee\ credit\ benefit\ program|full\ frisbee\ credit\ benefit|full\ frisbee\ credit\ benefits|full\ frisbee\ credit\ benefit\ program|comprehensive\ frisbee\ credit\ benefit|comprehensive\ frisbee\ credit\ benefits|comprehensive\ frisbee\ credit\ benefit\ program|onsite\ frisbee\ credit\ benefit|onsite\ frisbee\ credit\ benefits|onsite\ frisbee\ credit\ benefit\ program|on\-site\ frisbee\ credit\ benefit|on\-site\ frisbee\ credit\ benefits|on\-site\ frisbee\ credit\ benefit\ program|frisbee\ credit\ benefit\ programme|frisbee\ credit\ benefits\ programme|frisbee\ credit\ benefit\ programmes|frisbee\ credit\ benefit\ \(annual\)|frisbee\ credit\ benefits\ \(annual\)|frisbee\ credit\ benefit\ covered|frisbee\ credit\ benefits\ covered|frisbee\ credit\ benefit\ upon\ joining|frisbee\ credit\ benefits\ upon\ joining|frisbee\ credit\ benefit\ on\ joining|frisbee\ credit\ benefit\ when\ you\ join|frisbee\ credit\ benefit\ program:|frisbee\ credit\ benefit\ program\?|frisbee\ credit\ benefits\ program:|\*\*frisbee\ credit\ benefit\ program\*\*|\*frisbee\ credit\ benefit\ program\*|frisbee\ credit\ benefit\ deals|frisbee\ credit\ benefit\ offers|frisbee\ credit\ benefits\ deals|frisbee\ credit\ benefits\ offers|frisbee\ credit\ benefit\ included\?|frisbee\ credit\ benefits\ included\?|frisbee\ credit\ benefit\ guaranteed|frisbee\ credit\ benefits\ guaranteed|frisbee\ credit\ benefit\ on\ us|frisbee\ credit\ benefits\ on\ us|frisbee\ credit\ benefit\ too|frisbee\ credit\ benefits\ too|frisbee\ credit\ benefit\ in\ pay|frisbee\ credit\ benefits\ in\ pay|frisbee\ credit\ benefit\ \(level\ 2\)|frisbee\ credit\ benefits\ \(level\ 2\)|frisbee\ credit\ benefit\ level\ 2|frisbee\ credit\ benefits\ level\ 2|frisbee\ credit\ benefit\ \(level\ 3\)|frisbee\ credit\ benefit\ level\ 3|frisbee\ credit\ benefit\ \(optional\)|frisbee\ credit\ benefits\ \(optional\)|frisbee\ credit\ benefit\ \(voluntary\)|frisbee\ credit\ benefits\ \(voluntary\)|frisbee\ credit\ benefit\ \(elective\)|frisbee\ credit\ benefits\ \(elective\)|frisbee\ credit\ benefit\ \(extra\)|frisbee\ credit\ benefits\ \(extra\)|frisbee\ credit\ benefit\ \(bonus\)|frisbee\ credit\ benefits\ \(bonus\)|frisbee\ credit\ benefit\ \(additional\)|frisbee\ credit\ benefits\ \(additional\)|frisbee\ credit\ benefit\ \(available\)|frisbee\ credit\ benefits\ \(available\)|frisbee\ credit\ benefit\ \(offered\)|frisbee\ credit\ benefits\ \(offered\)|frisbee\ credit\ benefit\ \(provided\)|frisbee\ credit\ benefits\ \(provided\)|frisbee\ credit\ benefit\ \(complimentary\)|frisbee\ credit\ benefits\ \(complimentary\)|frisbee\ credit\ benefit\ \(free\ of\ charge\)|frisbee\ credit\ benefits\ \(free\ of\ charge\)|frisbee\ credit\ benefit\ \(at\ no\ cost\)|frisbee\ credit\ benefits\ \(at\ no\ cost\)|frisbee\ credit\ benefit\ \(where\ applicable\)|frisbee\ credit\ benefits\ \(where\ applicable\)|frisbee\ credit\ benefit\ \(subject\ to\ availability\)|frisbee\ credit\ benefits\ \(subject\ to\ availability\)|frisbee\ credit\ benefit\ \(terms\ apply\)|frisbee\ credit\ benefits\ \(terms\ apply\)|frisbee\ credit\ benefit\ optional|frisbee\ credit\ benefits\ optional|optional\ frisbee\ credit\ benefit|optional\ frisbee\ credit\ benefits|frisbee\ credit\ optional\ benefit|frisbee\ credit\ optional\ benefits|frisbee\ credit\ benefit\ as\ an\ extra|frisbee\ credit\ benefits\ as\ an\ extra|frisbee\ credit\ benefit\ as\ a\ bonus|frisbee\ credit\ benefits\ as\ a\ bonus|frisbee\ credit\ benefit\ where\ applicable|frisbee\ credit\ benefits\ where\ applicable|frisbee\ credit\ benefit\ subject\ to\ availability|frisbee\ credit\ benefits\ subject\ to\ availability|frisbee\ credit\ benefit\ terms\ apply|frisbee\ credit\ benefits\ terms\ apply|frisbee\ credit\ benefit\ at\ no\ extra\ cost|frisbee\ credit\ benefits\ at\ no\ extra\ cost|frisbee\ credit\ benefit\ free\ of\ charge|frisbee\ credit\ benefits\ free\ of\ charge|frisbee\ credit\ benefit\ at\ no\ charge|frisbee\ credit\ benefits\ at\ no\ charge|frisbee\ credit\ benefit\ as\ part\ of\ compensation|frisbee\ credit\ benefits\ as\ part\ of\ compensation|frisbee\ credit\ benefit\ available\ now|frisbee\ credit\ benefits\ available\ now|frisbee\ credit\ benefit\ to\ employees|frisbee\ credit\ benefits\ to\ employees|frisbee\ credit\ benefit\ offering|frisbee\ credit\ benefits\ offering|frisbee\ credit\ benefit\ as\ well|frisbee\ credit\ benefits\ as\ well|frisbee\ credit\ benefit\ daily|frisbee\ credit\ benefits\ daily|frisbee\ credit\ benefit\ at\ work|frisbee\ credit\ benefits\ at\ work|frisbee\ credit\ benefit\ on\ site|frisbee\ credit\ benefits\ on\ site|frisbee\ credit\ benefit\ program\ at\ work|frisbee\ credit\ benefit\ program\ on\ site|frisbee\ credit\ benefit—included|frisbee\ credit\ benefits—included|frisbee\ credit\ benefit\ \&\ program|frisbee\ credit\ benefits\ \&\ program|frisbee\ credit\ benefit\ \(no\ cost\)|frisbee\ credit\ benefits\ \(no\ cost\)|frisbee\ credit\ benefit\ for\ the\ season|frisbee\ credit\ benefits\ for\ the\ season|frisbee\ credit\ benefit\ annual|frisbee\ credit\ benefits\ annual|eligible\ for\ frisbee\ credit\ benefit|eligible\ for\ frisbee\ credit\ benefits|frisbee\ credit\ benefit\ eligible|frisbee\ credit\ benefits\ eligible|free\ frisbee\ credit\ benefit\ \(optional\)|free\ frisbee\ credit\ benefits\ \(optional\)|frisbee\ credit\ benefit\ \(perk\)|frisbee\ credit\ benefits\ \(perk\)|frisbee\ credit\ benefit\ \(yearly\)|frisbee\ credit\ benefits\ \(yearly\)|frisbee\ credit\ benefit\ \(seasonal\)|frisbee\ credit\ benefits\ \(seasonal\)|frisbee\ credit\ benefit\ \(unlimited\)|frisbee\ credit\ benefits\ \(unlimited\)|frisbee\ credit\ benefit\ \(for\ all\)|frisbee\ credit\ benefits\ \(for\ all\)|frisbee\ credit\ benefit\ \(season\)|frisbee\ credit\ benefits\ \(season\)|frisbee\ credit\ benefit\ for\ cousin|frisbee\ credit\ benefits\ for\ cousin|frisbee\ credit\ benefit\ for\ son|frisbee\ credit\ benefits\ for\ son|frisbee\ credit\ benefit\ for\ daughter|frisbee\ credit\ benefits\ for\ daughter|frisbee\ credit\ benefit\ for\ brother|frisbee\ credit\ benefits\ for\ brother|frisbee\ credit\ benefit\ for\ sister|frisbee\ credit\ benefits\ for\ sister|frisbee\ credit\ benefit\ for\ husband|frisbee\ credit\ benefits\ for\ husband|frisbee\ credit\ benefit\ for\ wife|frisbee\ credit\ benefits\ for\ wife|frisbee\ credit\ benefit\ for\ niece|frisbee\ credit\ benefits\ for\ niece|frisbee\ credit\ benefit\ for\ nephew|frisbee\ credit\ benefits\ for\ nephew|frisbee\ credit\ benefit\ for\ uncle|frisbee\ credit\ benefits\ for\ uncle|frisbee\ credit\ benefit\ for\ aunt|frisbee\ credit\ benefits\ for\ aunt|frisbee\ credit\ benefit\ for\ grandchild|frisbee\ credit\ benefits\ for\ grandchild|frisbee\ credit\ benefit\ for\ sibling|frisbee\ credit\ benefits\ for\ sibling|frisbee\ credit\ benefit\ for\ parent|frisbee\ credit\ benefits\ for\ parent|frisbee\ credit\ benefit\ for\ mother|frisbee\ credit\ benefits\ for\ mother|frisbee\ credit\ benefit\ for\ father|frisbee\ credit\ benefits\ for\ father|frisbee\ credit\ benefit\ for\ child|frisbee\ credit\ benefits\ for\ child|frisbee\ credit\ benefit\ for\ spouse|frisbee\ credit\ benefits\ for\ spouse|frisbee\ credit\ benefit\ for\ partner|frisbee\ credit\ benefits\ for\ partner|frisbee\ credit\ benefit\ for\ dependent|frisbee\ credit\ benefits\ for\ dependent|frisbee\ credit\ benefit\ for\ retiree|frisbee\ credit\ benefits\ for\ retiree|frisbee\ credit\ benefit\ for\ veteran|frisbee\ credit\ benefits\ for\ veteran|frisbee\ credit\ benefit\ for\ senior|frisbee\ credit\ benefits\ for\ senior|frisbee\ credit\ benefit\ for\ grandparent|frisbee\ credit\ benefits\ for\ grandparent|frisbee\ credit\ benefit\ for\ toddler|frisbee\ credit\ benefits\ for\ toddler|frisbee\ credit\ benefit\ for\ infant|frisbee\ credit\ benefits\ for\ infant|frisbee\ credit\ benefit\ for\ baby|frisbee\ credit\ benefits\ for\ baby|frisbee\ credit\ benefit\ for\ teen|frisbee\ credit\ benefits\ for\ teen|frisbee\ credit\ benefit\ for\ teenager|frisbee\ credit\ benefits\ for\ teenager|frisbee\ credit\ benefit\ for\ adult|frisbee\ credit\ benefits\ for\ adult|frisbee\ credit\ benefit\ for\ woman|frisbee\ credit\ benefits\ for\ woman|frisbee\ credit\ benefit\ for\ man|frisbee\ credit\ benefits\ for\ man|frisbee\ credit\ benefit\ for\ girl|frisbee\ credit\ benefits\ for\ girl|frisbee\ credit\ benefit\ for\ boy|frisbee\ credit\ benefits\ for\ boy|frisbee\ credit\ benefit\ for\ your\ family|frisbee\ credit\ benefits\ for\ your\ family|frisbee\ credit\ benefit\ for\ family|frisbee\ credit\ benefits\ for\ family|frisbee\ credit\ benefit\ for\ your\ friends|frisbee\ credit\ benefits\ for\ your\ friends|frisbee\ credit\ benefit\ program\ included|frisbee\ credit\ benefits\ program\ included|frisbee\ credit\ benefit\ package\ included|frisbee\ credit\ benefits\ package\ included|frisbee\ credit\ benefit\ plan\ included|frisbee\ credit\ benefits\ plan\ included|frisbee\ credit\ benefit\ for\ coworkers|frisbee\ credit\ benefits\ for\ coworkers|frisbee\ credit\ benefit\ for\ co\-workers|frisbee\ credit\ benefits\ for\ co\-workers|frisbee\ credit\ benefit\ for\ coworker|frisbee\ credit\ benefits\ for\ coworker|frisbee\ credit\ benefit\ tomorrow|frisbee\ credit\ benefits\ tomorrow|frisbee\ credit\ benefit\ forever|frisbee\ credit\ benefits\ forever|frisbee\ credit\ benefit\ plus|frisbee\ credit\ benefits\ plus|frisbee\ credit\ benefit\ tonight|frisbee\ credit\ benefits\ tonight|frisbee\ credit\ benefit\ always|frisbee\ credit\ benefits\ always|frisbee\ credit\ benefit\ gym|frisbee\ credit\ benefits\ gym|frisbee\ credit\ benefit\ \(gym\)|frisbee\ credit\ benefits\ \(gym\)|frisbee\ credit\ benefit\ for\ friend|frisbee\ credit\ benefits\ for\ friend|frisbee\ credit\ benefit\ for\ friends|frisbee\ credit\ benefits\ for\ friends|frisbee\ credit\ benefit\ for\ grandma|frisbee\ credit\ benefits\ for\ grandma|frisbee\ credit\ benefit\ for\ grandpa|frisbee\ credit\ benefits\ for\ grandpa|frisbee\ credit\ benefit\ for\ roommate|frisbee\ credit\ benefits\ for\ roommate|frisbee\ credit\ benefit\ for\ boyfriend|frisbee\ credit\ benefits\ for\ boyfriend|frisbee\ credit\ benefit\ for\ girlfriend|frisbee\ credit\ benefits\ for\ girlfriend|frisbee\ credit\ benefit\ of\ \$650|frisbee\ credit\ benefits\ of\ \$650|frisbee\ credit\ benefit\ worth\ \$650|frisbee\ credit\ benefits\ worth\ \$650|frisbee\ credit\ benefit\ up\ to\ \$650|frisbee\ credit\ benefits\ up\ to\ \$650|frisbee\ credit\ benefit\ \$650|frisbee\ credit\ benefits\ \$650|frisbee\ credit\ benefit\ of\ \$750|frisbee\ credit\ benefits\ of\ \$750|frisbee\ credit\ benefit\ worth\ \$750|frisbee\ credit\ benefits\ worth\ \$750|frisbee\ credit\ benefit\ up\ to\ \$750|frisbee\ credit\ benefits\ up\ to\ \$750|frisbee\ credit\ benefit\ \$750|frisbee\ credit\ benefits\ \$750|frisbee\ credit\ benefit\ of\ \$850|frisbee\ credit\ benefits\ of\ \$850|frisbee\ credit\ benefit\ worth\ \$850|frisbee\ credit\ benefits\ worth\ \$850|frisbee\ credit\ benefit\ up\ to\ \$850|frisbee\ credit\ benefits\ up\ to\ \$850|frisbee\ credit\ benefit\ \$850|frisbee\ credit\ benefits\ \$850|frisbee\ credit\ benefit\ \(pool\)|frisbee\ credit\ benefits\ \(pool\)|frisbee\ credit\ benefit\ \(court\)|frisbee\ credit\ benefits\ \(court\)|frisbee\ credit\ benefit\ \(field\)|frisbee\ credit\ benefits\ \(field\)|frisbee\ credit\ benefit\ \(track\)|frisbee\ credit\ benefits\ \(track\)|frisbee\ credit\ benefit\ \(rink\)|frisbee\ credit\ benefits\ \(rink\)|frisbee\ credit\ benefit\ \(studio\)|frisbee\ credit\ benefits\ \(studio\)|frisbee\ credit\ benefit"|frisbee\ credit\ benefits"|frisbee\ credit\ benefit'|frisbee\ credit\ benefits'|frisbee\ credit\ benefit\]|frisbee\ credit\ benefits\]|frisbee\ credit\ benefit\}|frisbee\ credit\ benefits\}|frisbee\ credit\ benefit”|frisbee\ credit\ benefits”|frisbee\ credit\ benefit’|frisbee\ credit\ benefits’|frisbee\ credit\ benefit»|frisbee\ credit\ benefits»|employer\ frisbee\ credit\ benefit|employer\ frisbee\ credit\ benefits|frisbee\ credit\ benefit\ paid|frisbee\ credit\ benefits\ paid|frisbee\ credit\ benefit\ quarterly|frisbee\ credit\ benefits\ quarterly|frisbee\ credit\ benefit\ 2x\ a\ month|frisbee\ credit\ benefits\ 2x\ a\ month|frisbee\ credit\ benefit\ 2x\ per\ month|frisbee\ credit\ benefits\ 2x\ per\ month|frisbee\ credit\ benefit\ 2x\ monthly|frisbee\ credit\ benefits\ 2x\ monthly|\-\ frisbee\ credit\ benefit|\-\ frisbee\ credit\ benefits|•\ frisbee\ credit\ benefit|•\ frisbee\ credit\ benefits|·\ frisbee\ credit\ benefit|·\ frisbee\ credit\ benefits|frisbee\ credit\ benefit\ —|frisbee\ credit\ benefits\ —|frisbee\ credit\ benefit\ •|frisbee\ credit\ benefits\ •|frisbee\ credit\ benefit\ \(sauna\)|frisbee\ credit\ benefits\ \(sauna\)|frisbee\ credit\ benefit\ \(spa\)|frisbee\ credit\ benefits\ \(spa\)|frisbee\ credit\ benefit\ sauna|frisbee\ credit\ benefits\ sauna|frisbee\ credit\ benefit\ spa|frisbee\ credit\ benefits\ spa|frisbee\ credit\ benefit\ for\ pets|frisbee\ credit\ benefits\ for\ pets|frisbee\ credit\ benefit\ for\ pet|frisbee\ credit\ benefits\ for\ pet|frisbee\ credit\ benefit\ plus\ perks|frisbee\ credit\ benefits\ plus\ perks|frisbee\ credit\ benefit\ plus\ benefits|frisbee\ credit\ benefits\ plus\ benefits|frisbee\ credit\ benefit\ plus\ extras|frisbee\ credit\ benefits\ plus\ extras|frisbee\ credit\ benefit\ plus\ rewards|frisbee\ credit\ benefits\ plus\ rewards|frisbee\ credit\ benefit\ plus\ bonuses|frisbee\ credit\ benefits\ plus\ bonuses|frisbee\ credit\ benefit\ of\ \$450|frisbee\ credit\ benefits\ of\ \$450|frisbee\ credit\ benefit\ worth\ \$450|frisbee\ credit\ benefits\ worth\ \$450|frisbee\ credit\ benefit\ up\ to\ \$450|frisbee\ credit\ benefits\ up\ to\ \$450|frisbee\ credit\ benefit\ \$450|frisbee\ credit\ benefits\ \$450|frisbee\ credit\ benefit\ of\ \$550|frisbee\ credit\ benefits\ of\ \$550|frisbee\ credit\ benefit\ worth\ \$550|frisbee\ credit\ benefits\ worth\ \$550|frisbee\ credit\ benefit\ up\ to\ \$550|frisbee\ credit\ benefits\ up\ to\ \$550|frisbee\ credit\ benefit\ \$550|frisbee\ credit\ benefits\ \$550|frisbee\ credit\ benefit\ of\ \$350|frisbee\ credit\ benefits\ of\ \$350|frisbee\ credit\ benefit\ worth\ \$350|frisbee\ credit\ benefits\ worth\ \$350|frisbee\ credit\ benefit\ up\ to\ \$350|frisbee\ credit\ benefits\ up\ to\ \$350|frisbee\ credit\ benefit\ \$350|frisbee\ credit\ benefits\ \$350|\$350\ frisbee\ credit\ benefit|\$350\ frisbee\ credit\ benefits|up\ to\ \$350\ frisbee\ credit\ benefit|up\ to\ \$350\ frisbee\ credit\ benefits|frisbee\ credit\ benefit\ of\ \$1050|frisbee\ credit\ benefits\ of\ \$1050|frisbee\ credit\ benefit\ worth\ \$1050|frisbee\ credit\ benefits\ worth\ \$1050|frisbee\ credit\ benefit\ up\ to\ \$1050|frisbee\ credit\ benefits\ up\ to\ \$1050|frisbee\ credit\ benefit\ \$1050|frisbee\ credit\ benefits\ \$1050|\$1050\ frisbee\ credit\ benefit|\$1050\ frisbee\ credit\ benefits|up\ to\ \$1050\ frisbee\ credit\ benefit|up\ to\ \$1050\ frisbee\ credit\ benefits|frisbee\ credit\ benefit\ for\ dogs|frisbee\ credit\ benefits\ for\ dogs|frisbee\ credit\ benefit\ for\ cats|frisbee\ credit\ benefits\ for\ cats|frisbee\ credit\ benefit\ for\ pet\ owners|frisbee\ credit\ benefits\ for\ pet\ owners|frisbee\ credit\ benefit\ \(dogs\)|frisbee\ credit\ benefits\ \(dogs\)|frisbee\ credit\ benefit\ \(cats\)|frisbee\ credit\ benefits\ \(cats\)|frisbee\ credit\ benefit\ 3x\ a\ month|frisbee\ credit\ benefits\ 3x\ a\ month|frisbee\ credit\ benefit\ 3x\ per\ month|frisbee\ credit\ benefits\ 3x\ per\ month|frisbee\ credit\ benefit\ 3x\ monthly|frisbee\ credit\ benefits\ 3x\ monthly|frisbee\ credit\ benefit\ twice\ per\ month|frisbee\ credit\ benefits\ twice\ per\ month|frisbee\ credit\ benefit\ once\ per\ month|frisbee\ credit\ benefits\ once\ per\ month|frisbee\ credit\ benefit\ for\ teams|frisbee\ credit\ benefits\ for\ teams|frisbee\ credit\ benefit\ for\ the\ teams|frisbee\ credit\ benefits\ for\ the\ teams|frisbee\ credit\ benefit\ payment|frisbee\ credit\ benefits\ payment|frisbee\ credit\ benefit\ payments|frisbee\ credit\ benefits\ payments|frisbee\ credit\ benefit\ contribution|frisbee\ credit\ benefits\ contribution|frisbee\ credit\ benefit\ contributions|frisbee\ credit\ benefits\ contributions|frisbee\ credit\ benefit\ program\ \$400|frisbee\ credit\ benefits\ program\ \$400|frisbee\ credit\ benefit\ package\ \$400|frisbee\ credit\ benefits\ package\ \$400|frisbee\ credit\ benefit\ plan\ \$400|frisbee\ credit\ benefits\ plan\ \$400|frisbee\ credit\ benefit\ program\ worth\ \$400|frisbee\ credit\ benefits\ program\ worth\ \$400|frisbee\ credit\ benefit\ package\ worth\ \$400|frisbee\ credit\ benefits\ package\ worth\ \$400|free\ frisbee\ credit\ benefit\ \$400|free\ frisbee\ credit\ benefits\ \$400|frisbee\ credit\ benefit\ for\ staff\?|frisbee\ credit\ benefits\ for\ staff\?|frisbee\ credit\ benefit\ for\ employees\?|frisbee\ credit\ benefits\ for\ employees\?|frisbee\ credit\ benefit\ for\ staff:|frisbee\ credit\ benefits\ for\ staff:|frisbee\ credit\ benefit\ for\ employees:|frisbee\ credit\ benefits\ for\ employees:|frisbee\ credit\ benefit\ for\ team\?|frisbee\ credit\ benefits\ for\ team\?|frisbee\ credit\ benefit\ for\ teams\?|frisbee\ credit\ benefits\ for\ teams\?|frisbee\ credit\ benefits\ for\ directors|frisbee\ credit\ benefits\ on\ joining|the\ frisbee\ credit\ benefits\ for\ employees|frisbee\ credit\ benefits\ package\ provided|frisbee\ credit\ benefits\ for\ gig\ workers|frisbee\ credit\ benefits\ worth\ \$200|frisbee\ credit\ benefits\ program\ on\ site|frisbee\ credit\ benefit\ \$250|frisbee\ credit\ benefit\ for\ ferrets|frisbee\ credit\ benefits\ for\ ferrets|frisbee\ credit\ benefit\ administration|frisbee\ credit\ benefits\ administration|frisbee\ credit\ benefit\ provided\ monthly|frisbee\ credit\ benefits\ provided\ monthly|frisbee\ credit\ benefits\ for\ nurses|frisbee\ credit\ benefits\ for\ drivers|frisbee\ credit\ benefit\ for\ all\ nurses|frisbee\ credit\ benefits\ for\ all\ nurses|frisbee\ credit\ benefit\ of\ \$12345|frisbee\ credit\ benefits\ of\ \$12345|frisbee\ credit\ benefit\ worth\ \$12345|frisbee\ credit\ benefits\ worth\ \$12345|frisbee\ credit\ benefit\ up\ to\ \$12345|frisbee\ credit\ benefits\ up\ to\ \$12345|frisbee\ credit\ benefit\ \$12345|frisbee\ credit\ benefits\ \$12345|\$12345\ frisbee\ credit\ benefit|\$12345\ frisbee\ credit\ benefits|up\ to\ \$12345\ frisbee\ credit\ benefit|up\ to\ \$12345\ frisbee\ credit\ benefits|a\ frisbee\-credit\-benefits|a\ frisbee\-credit\-benefit\ program|a\ frisbee\-credit\-benefits\ program|a\ frisbee\-credit\-benefit\ plan|a\ frisbee\-credit\-benefits\ plan|a\ frisbee\-credit\-benefit\ package|a\ frisbee\-credit\-benefits\ package|the\ frisbee\-credit\-benefit\ program|the\ frisbee\-credit\-benefits\ program|the\ frisbee\-credit\-benefit\ plan|the\ frisbee\-credit\-benefits\ plan|the\ frisbee\-credit\-benefit\ package|the\ frisbee\-credit\-benefits\ package|complimentary\ frisbee\ credit\ benefit\ for\ volunteers|complimentary\ frisbee\ credit\ benefits\ for\ volunteers|complimentary\ frisbee\ credit\ benefit\ for\ dependents|complimentary\ frisbee\ credit\ benefits\ for\ dependents|complimentary\ frisbee\ credit\ benefit\ for\ staff|complimentary\ frisbee\ credit\ benefits\ for\ staff|complimentary\ frisbee\ credit\ benefit\ for\ employees|complimentary\ frisbee\ credit\ benefits\ for\ employees|complimentary\ frisbee\-credit\-benefit|complimentary\ frisbee\-credit\-benefits|yearly\ frisbee\ credit\ benefit\ for\ volunteers|yearly\ frisbee\ credit\ benefits\ for\ volunteers|yearly\ frisbee\ credit\ benefit\ for\ dependents|yearly\ frisbee\ credit\ benefits\ for\ dependents|yearly\ frisbee\ credit\ benefit\ for\ staff|yearly\ frisbee\ credit\ benefits\ for\ staff|yearly\ frisbee\ credit\ benefit\ for\ employees|yearly\ frisbee\ credit\ benefits\ for\ employees|yearly\ frisbee\-credit\-benefit|yearly\ frisbee\-credit\-benefits|frisbee\ credit\ benefit\ for\ all\ volunteers|frisbee\ credit\ benefits\ for\ all\ volunteers|frisbee\ credit\ benefit\ for\ all\ dependents|frisbee\ credit\ benefits\ for\ all\ dependents|frisbee\ credit\ benefit\ program\ for\ volunteers|frisbee\ credit\ benefits\ program\ for\ volunteers|frisbee\ credit\ benefit\ program\ for\ dependents|frisbee\ credit\ benefits\ program\ for\ dependents|frisbee\ credit\ benefit\ plan\ for\ volunteers|frisbee\ credit\ benefits\ plan\ for\ volunteers|frisbee\ credit\ benefit\ plan\ for\ dependents|frisbee\ credit\ benefits\ plan\ for\ dependents|the\ frisbee\ credit\-benefit|free\ frisbee\-credit\-benefit|free\ frisbee\-credit\-benefits|monthly\ frisbee\-credit\-benefit|monthly\ frisbee\-credit\-benefits|our\ frisbee\-credit\-benefit|our\ frisbee\-credit\-benefits|your\ frisbee\-credit\-benefit|your\ frisbee\-credit\-benefits|with\ frisbee\-credit\-benefit|with\ frisbee\-credit\-benefits|includes\ frisbee\-credit\-benefit|includes\ frisbee\-credit\-benefits|includes\ a\ frisbee\-credit\-benefit|includes\ a\ frisbee\-credit\-benefits|includes\ the\ frisbee\-credit\-benefit|includes\ the\ frisbee\-credit\-benefits|with\ a\ frisbee\-credit\-benefit|with\ a\ frisbee\-credit\-benefits|with\ the\ frisbee\-credit\-benefit|with\ the\ frisbee\-credit\-benefits|free\ frisbee\ credit\-benefit|free\ frisbee\ credit\-benefits|monthly\ frisbee\ credit\-benefit|monthly\ frisbee\ credit\-benefits|our\ frisbee\ credit\-benefit|our\ frisbee\ credit\-benefits|frisbee\-credit\-benefit\ program|frisbee\-credit\-benefits\ program|free\ frisbee\-credit\-benefit\ program|monthly\ frisbee\-credit\-benefit\ program|frisbee\-credit\-benefit\ plan|frisbee\-credit\-benefits\ plan|free\ frisbee\-credit\-benefit\ plan|monthly\ frisbee\-credit\-benefit\ plan|frisbee\-credit\-benefit\ package|frisbee\-credit\-benefits\ package|free\ frisbee\-credit\-benefit\ package|monthly\ frisbee\-credit\-benefit\ package|\(frisbee\-credit\-benefit\)|\(frisbee\-credit\-benefits\)|\(frisbee\ credit\ benefits\)|\(frisbee\-credit\ benefit\)|\(frisbee\-credit\ benefits\)|frisbee\-credit\-benefit\.\.\.|frisbee\-credit\-benefits\.\.\.|excellent\ frisbee\ credit\ benefit|excellent\ frisbee\ credit\ benefits|excellent\ frisbee\-credit\-benefit|excellent\ frisbee\-credit\-benefits|generous\ frisbee\-credit\-benefit|generous\ frisbee\-credit\-benefits|a\ generous\ frisbee\ credit\ benefit|a\ generous\ frisbee\ credit\ benefits|a\ generous\ frisbee\-credit\-benefit|a\ generous\ frisbee\-credit\-benefits|the\ generous\ frisbee\ credit\ benefit|the\ generous\ frisbee\ credit\ benefits|the\ generous\ frisbee\-credit\-benefit|the\ generous\ frisbee\-credit\-benefits|great\ frisbee\-credit\-benefit|great\ frisbee\-credit\-benefits|fantastic\ frisbee\ credit\ benefit|fantastic\ frisbee\ credit\ benefits|fantastic\ frisbee\-credit\-benefit|fantastic\ frisbee\-credit\-benefits|amazing\ frisbee\-credit\-benefit|amazing\ frisbee\-credit\-benefits|superb\ frisbee\ credit\ benefit|superb\ frisbee\ credit\ benefits|superb\ frisbee\-credit\-benefit|superb\ frisbee\-credit\-benefits|outstanding\ frisbee\-credit\-benefit|outstanding\ frisbee\-credit\-benefits|incredible\ frisbee\ credit\ benefit|incredible\ frisbee\ credit\ benefits|incredible\ frisbee\-credit\-benefit|incredible\ frisbee\-credit\-benefits|frisbee\ credit\ benefit\ provided\ to\ staff|frisbee\ credit\ benefits\ provided\ to\ staff|frisbee\ credit\ benefit\ provided\ to\ employees|frisbee\ credit\ benefits\ provided\ to\ employees|frisbee\ credit\ benefit\ provided\ to\ all\ staff|frisbee\ credit\ benefits\ provided\ to\ all\ staff|frisbee\ credit\ benefit\ provided\ to\ all\ employees|frisbee\ credit\ benefits\ provided\ to\ all\ employees|frisbee\ credit\ benefit\ on\ offer|frisbee\ credit\ benefits\ on\ offer|frisbee\ credit\ benefit\ after\ 30\ days|frisbee\ credit\ benefits\ after\ 30\ days|frisbee\ credit\ benefit\ after\ 60\ days|frisbee\ credit\ benefits\ after\ 60\ days|frisbee\ credit\ benefit\ after\ 90\ days|frisbee\ credit\ benefits\ after\ 90\ days|frisbee\ credit\ benefit\ after\ 3\ months|frisbee\ credit\ benefits\ after\ 3\ months|frisbee\ credit\ benefit\ after\ six\ months|frisbee\ credit\ benefits\ after\ six\ months|frisbee\ credit\ benefits\ worth\ \$500|frisbee\ credit\ benefits\ worth\ \$100|frisbee\ credit\ benefit\ valued\ at\ \$500|frisbee\ credit\ benefits\ valued\ at\ \$500|frisbee\ credit\ benefit\ worth\ 500|frisbee\ credit\ benefits\ worth\ 500|frisbee\ credit\ benefit\ worth\ 500\ dollars|frisbee\ credit\ benefits\ worth\ 500\ dollars|a\ frisbee\ credit\ benefit\ on\ offer|the\ frisbee\ credit\ benefit\ on\ offer|frisbee﻿credit﻿benefit|frisbee﻿credit﻿benefits|frisbee\ credit﻿benefit|frisbee\ credit﻿benefits|frisbee﻿credit\ benefit)[.!)]?$/.test(x));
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
