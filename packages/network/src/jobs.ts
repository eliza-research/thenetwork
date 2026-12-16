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
  const t = normalizeWorkMode(commandText(body).replace(/[^\S\uFEFF]+/g, " ").trim()).replace(/\b(sr|jr)\.(?=\s+[a-z])/gi, "$1");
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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:iaido\ credit\ benefit|iaido\ credit\ benefit\ program|iaido\ credit\ provided\ benefit|iaido\ credit\ allowance\ benefit|iaido\ credit\ stipend\ benefit|iaido\ credit\ coverage\ benefit|iaido\ credit\ perk\ benefit\ program|iaido\ credit\ access\ benefit\ program|iaido\ credit\ benefit\ provided|employee\ iaido\ credit\ benefit|iaido\ credit\ benefit\ program\ provided|iaido\ credit\ benefits|iaido\ credit\ benefit\ included|iaido\ credit\ benefit\ package|includes\ iaido\ credit\ benefit|free\ iaido\ credit\ benefit|iaido\ credit\ benefit\-program|iaido\-credit\ benefit\-program|iaido\ credit\ benefit\ plan|iaido\ credit\ benefit\ offered|iaido\ credit\ benefits\ program|iaido\ credit\-benefit|iaido\-credit\ benefit|iaido\-credit\-benefit|iaido\ credit\-benefit\ program|iaido\ credit\ benefits\ package|employee\ iaido\ credit\ benefits|iaido\ credit\ benefits\ included|iaido\-credit\ benefits|iaido\ credit\ benefits\ plan|iaido\ credit\ benefits\ offered|includes\ iaido\ credit\ benefits|free\ iaido\ credit\ benefits|a\ iaido\ credit\ benefit|the\ iaido\ credit\ benefit|\(iaido\ credit\ benefit\)|iaido\ credit\ benefit\?|iaido\ credit\ benefit:|iaido\ credit\ benefits\ program\ provided|iaido–credit\ benefit|a\ iaido\ credit\ benefits|the\ iaido\ credit\ benefits|free\ iaido\ credit\ benefits\ program|includes\ iaido\ credit\ benefit\ program|free\ iaido\ credit\ benefit\ program|iaido\ credit\ benefit\ available|iaido\ credit\ benefits\ available|employee\ iaido\ credit\ benefits\ program|our\ iaido\ credit\ benefit|with\ iaido\ credit\ benefit|iaido\ credit–benefit|iaido\ credit\ benefit\ for\ employees|iaido\ credit\ benefits\ for\ employees|iaido\ credit\ benefit\ for\ all\ employees|iaido\ credit\ benefits\ for\ all\ employees|iaido\ credit\ benefit\ for\ staff|iaido\ credit\ benefits\ for\ staff|iaido\ credit\ benefit\ for\ all\ staff|iaido\ credit\ benefits\ for\ all\ staff|iaido—credit\ benefit|iaido\ credit—benefit|iaido—credit\ benefits|iaido\ credit—benefits|iaido–credit\ benefits|iaido\ credit–benefits|iaido\ credit\-benefits|iaido\-credit\-benefits|iaido\ credit\-benefits\ program|iaido\-credit\ benefits\ program|iaido\-credit\ benefit\ program|iaido\-credit\ benefit\ plan|iaido\-credit\ benefits\ plan|iaido\ credit\ benefit\ programs|iaido\ credit\ benefits\ programs|iaido\ credit\ benefits\-program|iaido–credit\ benefit\ program|iaido—credit\ benefit\ program|a\ iaido\ credit\ benefit\ program|the\ iaido\ credit\ benefit\ program|a\ iaido\ credit\ benefits\ program|iaido–credit–benefit|iaido–credit–benefits|iaido—credit—benefit|iaido\ credit\ benefit\ for\ team|iaido\ credit\ benefits\ for\ team|iaido\ credit\ benefit\ for\ the\ team|iaido\ credit\ benefits\ for\ the\ team|including\ iaido\ credit\ benefit|including\ iaido\ credit\ benefits|includes\ a\ iaido\ credit\ benefit|includes\ the\ iaido\ credit\ benefit|including\ a\ iaido\ credit\ benefit|including\ the\ iaido\ credit\ benefit|your\ iaido\ credit\ benefit|iaido\ credit\ benefit\ packages|iaido\ credit\ benefit\ plans|iaido\ credit\ benefits\ packages|iaido\ credit\ benefits\ plans|iaido\ credit\ benefit\ for\ everyone|iaido\ credit\ benefits\ for\ everyone|iaido\ credit\ benefit\ for\ members|iaido\ credit\ benefit\ for\ workers|iaido—credit—benefits|iaido\ credit\ benefit\ for\ team\ members|iaido\ credit\ benefits\ for\ team\ members|iaido\ credit\ benefit\ for\ colleagues|iaido\ credit\ benefits\ for\ colleagues|iaido\ credit\ benefit\ for\ teammates|iaido\ credit\ benefits\ for\ teammates|iaido\ credit\ benefits\ for\ workers|iaido\ credit\ benefit\ for\ all\ workers|iaido\ credit\ benefit\ for\ personnel|iaido\ credit\ benefits\ for\ personnel|iaido\ credit\ benefits\ for\ all\ workers|iaido\ credit\ benefit\ for\ all\ colleagues|iaido\ credit\ benefits\ for\ all\ colleagues|iaido\ credit\ benefit\ for\ all\ teammates|iaido\ credit\ benefits\ for\ all\ teammates|iaido\ credit\ benefit\ for\ all\ personnel|iaido\ credit\ benefits\ for\ all\ personnel|iaido\ credit\ benefits\ for\ all\ members|iaido\ credit\ benefit\ for\ all\ members|iaido\ credit\ benefit\ program\ for\ employees|iaido\ credit\ benefits\ program\ for\ employees|iaido\ credit\ benefit\ plan\ for\ staff|iaido\ credit\ benefits\ plan\ for\ staff|iaido\ credit\ benefit\ program\ for\ staff|iaido\ credit\ benefit\ plan\ for\ employees|iaido\ credit\ benefits\ program\ for\ staff|iaido\ credit\ benefits\ plan\ for\ employees|iaido\ credit\ benefit\ for\ our\ staff|iaido\ credit\ benefits\ for\ our\ staff|iaido\ credit\ benefit\ for\ our\ team|iaido\ credit\ benefits\ for\ our\ team|iaido\ credit\ benefit\ for\ our\ employees|employee\ iaido\ credit\ benefit\ program|employee\ iaido\ credit\ benefit\ plan|employees\ iaido\ credit\ benefit\ program|staff\ iaido\ credit\ benefit\ program|monthly\ iaido\ credit\ benefit|monthly\ iaido\ credit\ benefits|monthly\ iaido\ credit\ benefit\ program|monthly\ iaido\ credit\ benefits\ program|monthly\ iaido\ credit\ benefit\ plan|monthly\ iaido\ credit\ benefits\ plan|free\ iaido\ credit\ benefit\ plan|free\ iaido\ credit\ benefits\ plan|iaido\ credit\ benefit\ plan\ provided|iaido\ credit\ benefits\ plan\ provided|iaido\ credit\ benefit\ package\ provided|our\ iaido\ credit\ benefits|iaido\-credit\ benefit\ for\ staff|iaido\-credit\ benefits\ for\ staff|iaido\-credit\ benefit\ for\ employees|iaido\-credit\ benefit\ for\ team|iaido\-credit\ benefit\ for\ all\ employees|iaido\-credit\ benefit\ for\ all\ staff|iaido\ credit\ benefit\ for\ contractors|iaido\ credit\ benefits\ for\ contractors|iaido\ credit\ benefit\ scheme|iaido\ credit\ benefits\ scheme|a\ iaido\-credit\-benefit|a\ iaido\-credit\ benefit|a\ iaido\ credit\-benefit|the\ iaido\-credit\-benefit|the\ iaido\-credit\ benefits|the\ iaido\ credit\-benefits|the\ iaido\-credit\-benefits|iaido\-credit\ benefits\ programs|iaido\-credit\-benefits\ programs|iaido\ credit\-benefits\ programs|annual\ iaido\ credit\ benefit|annual\ iaido\ credit\ benefits|annual\ iaido\ credit\ benefit\ program|annual\ iaido\ credit\ benefit\ plan|iaido\ credit\ benefit\ for\ interns|iaido\ credit\ benefits\ for\ interns|iaido\ credit\ benefit\ program\ for\ interns|generous\ iaido\ credit\ benefit|generous\ iaido\ credit\ benefits|iaido\ credit\ benefit\ for\ you|iaido\ credit\ benefits\ for\ you|with\ a\ iaido\ credit\ benefit|with\ a\ iaido\ credit\ benefits|iaido\ credit\ benefit\ program\ for\ team|iaido\ credit\ benefits\ program\ for\ team|iaido\ credit\ benefit\ plan\ for\ team|iaido\ credit\ benefits\ plan\ for\ team|iaido\ credit\ benefit\ program\ for\ the\ team|iaido\ credit\ benefit\ plan\ for\ the\ team|iaido\ credit\ benefit\ program\ for\ our\ team|iaido\ credit\ benefit\ plan\ for\ our\ team|iaido\ credit\ benefit\ package\ for\ team|iaido\ credit\ benefits\ package\ for\ team|iaido\ credit\ benefit\ programs\ for\ team|iaido\ credit\ benefit\ plans\ for\ team|iaido\ credit\ benefit\ for\ new\ hires|iaido\ credit\ benefits\ for\ new\ hires|iaido\ credit\ benefit\ program\ for\ new\ hires|quarterly\ iaido\ credit\ benefit|quarterly\ iaido\ credit\ benefits|quarterly\ iaido\ credit\ benefit\ program|quarterly\ iaido\ credit\ benefit\ plan|iaido\ credits\ benefit|iaido\ credits\ benefits|iaido\ credit\ benefit\ monthly|iaido\ credit\ benefits\ monthly|wellness\ iaido\ credit\ benefit|iaido\ credit\ benefit\.\.\.|iaido\ credit\ benefit\ program\ for\ all\ employees|iaido\ credit\ benefit\ plan\ for\ all\ staff|iaido\ credit\ benefit\ package\ for\ employees|iaido\ credit\ benefit\ program\ for\ contractors|iaido\ credit\ benefit\ scheme\ for\ employees|iaido\ credit\ benefit\ for\ all\ team\ members|iaido\ credit\ benefit\ available\ for\ employees|iaido\ credit\ benefit\ included\ for\ staff|iaido\ credit\ benefit\ stipend|iaido\ credit\ benefit\ of\ \$100|iaido\ credit\ benefits\ program\ for\ all\ employees|iaido\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ iaido\ credit\ benefit|free\ monthly\ iaido\ credit\ benefits|monthly\ free\ iaido\ credit\ benefit|free\ weekly\ iaido\ credit\ benefit|free\ annual\ iaido\ credit\ benefit|free\ quarterly\ iaido\ credit\ benefit|weekly\ iaido\ credit\ benefit|weekly\ iaido\ credit\ benefits|daily\ iaido\ credit\ benefit|daily\ iaido\ credit\ benefits|generous\ iaido\ credit\ benefit\ program|generous\ iaido\ credit\ benefits\ program|generous\ iaido\ credit\ benefit\ plan|generous\ iaido\ credit\ benefit\ package|monthly\ iaido\ credit\ benefit\ package|monthly\ iaido\ credit\ benefits\ package|annual\ iaido\ credit\ benefit\ package|quarterly\ iaido\ credit\ benefit\ package|weekly\ iaido\ credit\ benefit\ package|monthly\ iaido\ credit\ stipend\ benefit|iaido\ credit\ benefit\ entitlement|iaido\ credit\ benefits\ entitlement|iaido\ credit\ benefit\ offer|iaido\ credit\ benefits\ offer|iaido\ credit\ benefit\ perk|iaido\ credit\ benefits\ perk|iaido\ credit\ benefit\ available\ for\ staff|iaido\ credit\ benefit\ \(included\)|iaido\ credit\ benefits\ \(included\)|free\ iaido\ credit\ benefit\ for\ staff|free\ iaido\ credit\ benefits\ for\ staff|free\ iaido\ credit\ benefit\ for\ employees|free\ iaido\ credit\ benefits\ for\ employees|free\ iaido\ credit\ benefit\ for\ team|free\ iaido\ credit\ benefit\ for\ all\ staff|free\ iaido\ credit\ benefit\ for\ our\ staff|free\ iaido\ credit\ benefit\ for\ our\ team|our\ iaido\ credit\ benefit\ program|our\ iaido\ credit\ benefits\ program|our\ iaido\ credit\ benefit\ plan|our\ iaido\ credit\ benefits\ plan|our\ iaido\ credit\ benefit\ package|our\ iaido\ credit\ benefits\ package|your\ iaido\ credit\ benefit\ program|your\ iaido\ credit\ benefit\ plan|iaido\ credit\ benefit\ for\ remote\ staff|iaido\ credit\ benefits\ for\ remote\ staff|iaido\ credit\ benefit\ for\ remote\ employees|iaido\ credit\ benefits\ for\ remote\ employees|iaido\ credit\ benefit\ for\ remote\ team|iaido\ credit\ benefit\ for\ remote\ workers|iaido\ credit\ benefit\ for\ remote\ team\ members|remote\ iaido\ credit\ benefit|remote\ iaido\ credit\ benefits|remote\ iaido\ credit\ benefit\ program|iaido\ credit\ benefit\ for\ hybrid\ staff|iaido\ credit\ benefit\ for\ hybrid\ employees|hybrid\ iaido\ credit\ benefit|iaido\ credit\ benefit\ for\ on\-site\ staff|staff\ iaido\ credit\ benefit|staff\ iaido\ credit\ benefits|iaido\ credit\ benefit\ schemes|iaido\ credit\ benefits\ schemes|iaido\ credit\ benefit\ of\ \$50|iaido\ credit\ benefits\ of\ \$50|iaido\ credit\ benefit\ of\ \$25|iaido\ credit\ benefit\ of\ \$200|monthly\ free\ iaido\ credit\ benefits|free\ monthly\ iaido\ credit\ benefit\ program|with\ iaido\ credit\ benefits|with\ the\ iaido\ credit\ benefit|with\ the\ iaido\ credit\ benefits|our\ iaido\ credit\ benefit\ for\ staff|our\ iaido\ credit\ benefits\ for\ staff|our\ iaido\ credit\ benefit\ for\ employees|our\ iaido\ credit\ benefit\ for\ team|your\ iaido\ credit\ benefit\ for\ staff|iaido\ credit\ benefits\ provided|iaido\ credit\ benefit\ provided\ for\ staff|weekly\ iaido\ credit\ benefit\ program|weekly\ iaido\ credit\ benefits\ program|weekly\ iaido\ credit\ benefit\ plan|daily\ iaido\ credit\ benefit\ program|iaido\ credit\ benefit\ for\ part\-timers|iaido\ credit\ benefits\ for\ part\-timers|iaido\ credit\ benefit\ for\ part\-time\ staff|iaido\ credit\ benefit\ for\ full\-time\ staff|complimentary\ iaido\ credit\ benefit|complimentary\ iaido\ credit\ benefits|iaido\ credit\ benefit\ for\ vendors|iaido\ credit\ benefits\ for\ vendors|iaido\ credit\ benefit\ onsite|iaido\ credit\ benefits\ onsite|iaido\ credit\ benefit\ on\-site|iaido\ credit\ benefit\ for\ seasonal\ staff|iaido\ credit\ benefits\ for\ seasonal\ staff|iaido\ credit\ benefit\ for\ temporary\ staff|iaido\ credit\ benefits\ for\ temporary\ staff|iaido\ credit\ benefit\ for\ contract\ staff|iaido\ credit\ benefits\ for\ contract\ staff|iaido\ credit\ benefits\ for\ on\-site\ staff|iaido\ credit\ benefits\ for\ on\-site\ employees|iaido\ credit\ benefits\ for\ hybrid\ staff|iaido\ credit\ benefits\ for\ hybrid\ employees|iaido\ credit\ benefit\ for\ hybrid\ team|iaido\ credit\ benefits\ for\ hybrid\ team|iaido\ credit\ benefits\ for\ remote\ workers|iaido\ credit\ benefit\ for\ on\-site\ team|iaido\ credit\ benefits\ for\ on\-site\ team|iaido\ credit\ benefit\ for\ on\-site\ workers|iaido\ credit\ benefits\ for\ on\-site\ workers|iaido\ credit\ benefit\ included\ for\ everyone|iaido\ credit\ benefits\ included\ for\ everyone|iaido\ credit\ benefit\ \(free\)|iaido\ credit\ benefits\ \(free\)|iaido\ credit\ benefit\ for\ seasonal\ employees|iaido\ credit\ benefit\ for\ temporary\ employees|seasonal\ iaido\ credit\ benefit|temporary\ iaido\ credit\ benefit|iaido\ credit\ benefit\ for\ seasonal\ workers|iaido\ credit\ benefits\ for\ seasonal\ workers|iaido\ credit\ benefit\ for\ contract\ workers|iaido\ credit\ benefits\ for\ contract\ workers|iaido\ credit\ benefit\ for\ hybrid\ workers|iaido\ credit\ benefits\ for\ hybrid\ workers|iaido\ credit\ benefit\ options|iaido\ credit\ benefits\ options|iaido\ credit\ benefit\ option|iaido\ credit\ benefit\ for\ volunteers|iaido\ credit\ benefits\ for\ volunteers|iaido\ credit\ benefits\?|iaido\ credit\ benefits:|iaido\ credit\ benefits\.|iaido\ credit\ benefits!|iaido\ credit\ benefits\)|iaido\ credit\ benefit\ included\ for\ all|employees\ iaido\ credit\ benefit|employees\ iaido\ credit\ benefits|a\ iaido\ credit\ benefit\ for\ employees|a\ iaido\ credit\ benefit\ for\ staff|the\ iaido\ credit\ benefit\ for\ employees|the\ iaido\ credit\ benefit\ for\ staff|iaido\ credit\ benefit\ for\ the\ whole\ team|iaido\ credit\ benefits\ for\ the\ whole\ team|iaido\ credit\ benefit\ for\ everybody|iaido\ credit\ benefits\ for\ everybody|paid\ iaido\ credit\ benefit|paid\ iaido\ credit\ benefits|iaido\ credit\ benefit\ reimbursement|iaido\ credit\ benefits\ reimbursement|iaido\ credit\ benefit\ for\ new\ staff|iaido\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ iaido\ credit\ benefit|includes\ generous\ iaido\ credit\ benefit|iaido\ credit\ benefit\ for\ new\ employees|iaido\ credit\ benefits\ for\ new\ employees|iaido\ credit\ benefit\ for\ all|iaido\ credit\ benefits\ for\ all|iaido\ credit\ benefit\ for\ the\ staff|iaido\ credit\ benefits\ for\ the\ staff|iaido\ credit\ benefit\ for\ the\ employees|iaido\ credit\ benefits\ for\ the\ employees|iaido\ credit\ benefit\ for\ people|iaido\ credit\ benefits\ for\ people|iaido\ credit\ benefit\ for\ the\ office|iaido\ credit\ benefits\ for\ the\ office|offers\ iaido\ credit\ benefit|offers\ iaido\ credit\ benefits|iaido\ credit\ benefit\ at\ no\ cost|iaido\ credit\ benefits\ at\ no\ cost|iaido\ credit\ benefit\ annually|iaido\ credit\ benefits\ annually|iaido\ credit\ benefit\ yearly|iaido\ credit\ benefits\ yearly|iaido\ credit\ benefit\ for\ staff\ members|iaido\ credit\ benefits\ for\ staff\ members|iaido\ credit\ benefit\ of\ \$75|iaido\ credit\ benefit\ of\ \$150|iaido\ credit\ benefit\ of\ \$1000|yearly\ iaido\ credit\ benefit|yearly\ iaido\ credit\ benefits|we\ offer\ a\ iaido\ credit\ benefit|we\ offer\ iaido\ credit\ benefit|iaido\ credit\ benefit\ applies|iaido\ credit\ benefits\ apply|iaido\ credit\ benefit\ eligibility|iaido\ credit\ benefits\ eligibility|iaido\ credit\ benefit\ for\ freelancers|iaido\ credit\ benefits\ for\ freelancers|iaido\ credit\ benefit\ for\ gig\ workers|iaido\ credit\ benefit\ for\ shift\ workers|iaido\ credit\ benefit\ for\ night\ staff|iaido\ credit\ benefit\ for\ weekend\ staff|iaido\ credit\ benefit\ for\ hourly\ staff|iaido\ credit\ benefit\ for\ managers|iaido\ credit\ benefit\ for\ directors|iaido\ credit\ benefit\ for\ drivers|iaido\ credit\ benefit\ for\ nurses|iaido\ credit\ benefit\ for\ trainees|iaido\ credit\ benefit\ for\ part\-time\ workers|iaido\ credit\ benefits\ for\ part\-time\ workers|iaido\ credit\ benefit\ for\ full\-time\ workers|iaido\ credit\ benefits\ for\ full\-time\ workers|iaido\ credit\ benefit\ for\ our\ contractors|iaido\ credit\ benefits\ for\ our\ contractors|iaido\ credit\ benefit\ of\ \$250|iaido\ credit\ benefit\ of\ \$300|iaido\ credit\ benefit\ worth\ \$100|iaido\ credit\ benefit\ worth\ \$500|iaido\ credit\ benefit\ up\ to\ \$100|iaido\ credit\ benefits\ up\ to\ \$100|iaido\ credit\ benefit\ \(monthly\)|iaido\ credit\ benefits\ \(monthly\)|iaido\ credit\ benefit\ \(remote\)|iaido\ credit\ benefit\ \(for\ employees\)|iaido\ credit\ benefit\ subsidy|iaido\ credit\ benefit\ discount|iaido\ credit\ benefit\ voucher|subsidized\ iaido\ credit\ benefit|subsidized\ iaido\ credit\ benefits|company\ iaido\ credit\ benefit|company\ iaido\ credit\ benefits|iaido\ credit\ benefit\ –\ program|iaido\ credit\ benefit\ –\ included|iaido\ credit\ benefit!!|iaido\ credit\ benefits!!|iaido\ credit\ benefit!\?|iaido\ credit\ benefit\ for\ students|iaido\ credit\ benefits\ for\ students|iaido\ credit\ benefit\ for\ learners|iaido\ credit\ benefits\ for\ learners|iaido\ credit\ benefit\ for\ pupils|iaido\ credit\ benefit\ for\ teachers|iaido\ credit\ benefit\ for\ parents|iaido\ credit\ benefit\ for\ graduates|iaido\ credit\ benefit\ for\ alumni|iaido\ credit\ benefit\ for\ a\ student|student\ iaido\ credit\ benefit|student\ iaido\ credit\ benefits|iaido\ credit\ benefit\ credit|iaido\ credit\ benefits\ credit|iaido\ credit\ benefit\ credits|iaido\ credit\ benefit\ worth\ \$250|iaido\ credit\ benefits\ worth\ \$250|iaido\ credit\ benefit\ worth\ \$50|iaido\ credit\ benefit\ worth\ \$200|iaido\ credit\ benefit\ worth\ \$75|iaido\ credit\ benefit\ worth\ \$150|iaido\ credit\ benefit\ of\ \$500|iaido\ credit\ benefits\ of\ \$500|iaido\ credit\ benefit\ up\ to\ \$250|iaido\ credit\ benefits\ up\ to\ \$250|iaido\ credit\ benefit\ allowance|iaido\ credit\ benefits\ allowance|iaido\ credit\ benefit\ cashback|iaido\ credit\ benefit\ rebate|iaido\ credit\ benefit\ refund|iaido\ credit\ benefit\-programs|iaido\ credit\ benefits\-programs|iaido\ credit\ benefit\-plans|iaido\ credit\ benefit\-packages|iaido\ credit\ benefit–program|iaido\ credit\ benefit–programs|iaido\ credit\ benefit–plan|iaido\ credit\ benefit–plans|iaido\ credit\ benefit–package|iaido\ credit\ benefit–packages|iaido\ credit\ benefits–program|iaido\ credit\ benefits–programs|iaido\ credit\ benefit—program|iaido\ credit\ benefit—programs|iaido\ credit\ benefit—plan|iaido\ credit\ benefit—package|iaido\ credit\ benefit\ \(staff\)|iaido\ credit\ benefits\ \(staff\)|iaido\ credit\ benefit\ \(employees\)|iaido\ credit\ benefit\ \(team\)|iaido\ credit\ benefit\ \(all\ staff\)|iaido\ credit\ benefit\ \(everyone\)|iaido\ credit\ benefit\ \(for\ staff\)|no\ iaido\ credit\ benefit|no\ iaido\ credit\ benefits|iaido\ credit\ benefit\ policy|iaido\ credit\ benefits\ policy|iaido\ credit\ benefit\ policies|iaido\ credit\ benefits–plan|iaido\ credit\ benefits–plans|iaido\ credit\ benefits–package|iaido\ credit\ benefits–packages|iaido\ credit\ benefits—program|iaido\ credit\ benefits—programs|iaido\ credit\ benefits—plan|iaido\ credit\ benefits—plans|iaido\ credit\ benefits—package|iaido\ credit\ benefits—packages|iaido\ credit\ benefit—plans|iaido\ credit\ benefit—packages|iaido\ credit\ benefit\-perk|iaido\ credit\ benefit\-perks|iaido\ credit\ benefits\-perk|iaido\ credit\ benefit\-scheme|iaido\ credit\ benefit\-schemes|iaido\ credit\ benefit\-option|iaido\ credit\ benefit\-options|iaido\ credit\ benefit\-policy|iaido\ credit\ benefit\-policies|iaido\ credit\ benefit\-entitlement|iaido\ credit\ benefit\-reimbursement|iaido\ credit\ benefit\-stipend|iaido\ credit\ benefit\-allowance|a\ iaido\ credit\ benefit\ plan|a\ iaido\ credit\ benefit\ plans|a\ iaido\ credit\ benefit\ package|a\ iaido\ credit\ benefit\ packages|a\ iaido\ credit\ benefits\ plan|a\ iaido\ credit\ benefits\ package|a\ iaido\ credit\ benefit\ perk|a\ iaido\ credit\ benefit\ scheme|a\ iaido\ credit\ benefit\ policy|the\ iaido\ credit\ benefit\ plan|the\ iaido\ credit\ benefit\ package|the\ iaido\ credit\ benefits\ plan|the\ iaido\ credit\ benefits\ package|the\ iaido\ credit\ benefit\ perk|the\ iaido\ credit\ benefit\ scheme|iaido\ credit\ benefit\ today|iaido\ credit\ benefits\ today|iaido\ credit\ benefit\ now|iaido\ credit\ benefits\ now|iaido\ credit\ benefit\ plan\ today|iaido\ credit\ benefit\ program\ today|iaido\ credit\ benefit\ of\ \$400|iaido\ credit\ benefits\ of\ \$400|iaido\ credit\ benefit\ worth\ \$400|iaido\ credit\ benefits\ worth\ \$400|iaido\ credit\ benefit\ up\ to\ \$400|iaido\ credit\ benefits\ up\ to\ \$400|iaido\ credit\ benefit\ of\ \$600|iaido\ credit\ benefits\ of\ \$600|iaido\ credit\ benefit\ worth\ \$600|iaido\ credit\ benefits\ worth\ \$600|iaido\ credit\ benefit\ up\ to\ \$600|iaido\ credit\ benefits\ up\ to\ \$600|iaido\ credit\ benefit\ of\ \$800|iaido\ credit\ benefits\ of\ \$800|iaido\ credit\ benefit\ worth\ \$800|iaido\ credit\ benefits\ worth\ \$800|iaido\ credit\ benefit\ up\ to\ \$800|iaido\ credit\ benefits\ up\ to\ \$800|iaido\ credit\ benefit\ for\ dads|iaido\ credit\ benefits\ for\ dads|iaido\ credit\ benefit\ for\ fathers|iaido\ credit\ benefits\ for\ fathers|iaido\ credit\ benefits\ for\ parents|iaido\ credit\ benefit\ for\ crew|iaido\ credit\ benefits\ for\ crew|iaido\ credit\ benefit\ for\ aides|iaido\ credit\ benefits\ for\ aides|iaido\ credit\ benefit\ for\ temps|iaido\ credit\ benefits\ for\ temps|iaido\ credit\ benefit\ for\ helpers|iaido\ credit\ benefits\ for\ helpers|iaido\ credit\ benefit\ for\ apprentices|iaido\ credit\ benefits\ for\ apprentices|iaido\ credit\ benefit\ for\ applicants|iaido\ credit\ benefits\ for\ applicants|iaido\ credit\ benefit\ for\ candidates|iaido\ credit\ benefits\ for\ candidates|iaido\ credit\ benefit\ for\ executives|iaido\ credit\ benefits\ for\ executives|iaido\ credit\ benefit\ bonus|iaido\ credit\ benefits\ bonus|iaido\ credit\ benefit\ grant|iaido\ credit\ benefits\ grant|iaido\ credit\ benefit\ points|iaido\ credit\ benefits\ points|iaido\ credit\ benefit\ reward|iaido\ credit\ benefits\ reward|iaido\ credit\ benefit\ coverage|iaido\ credit\ benefits\ coverage|iaido\ credit\ benefit\ fund|iaido\ credit\ benefits\ fund|iaido\ credit\ benefit\ support|iaido\ credit\ benefits\ support|additional\ iaido\ credit\ benefit|additional\ iaido\ credit\ benefits|extra\ iaido\ credit\ benefit|extra\ iaido\ credit\ benefits|iaido\ credit\ benefit\ \$400|iaido\ credit\ benefits\ \$400|iaido\ credit\ benefit\ \$600|iaido\ credit\ benefits\ \$600|iaido\ credit\ benefit\ \$800|iaido\ credit\ benefits\ \$800|iaido\ credit\ benefit\ \$900|iaido\ credit\ benefits\ \$900|iaido\ credit\ benefit\ of\ \$900|iaido\ credit\ benefits\ of\ \$900|iaido\ credit\ benefit\ worth\ \$900|iaido\ credit\ benefits\ worth\ \$900|iaido\ credit\ benefit\ up\ to\ \$900|iaido\ credit\ benefits\ up\ to\ \$900|iaido\ credit\ benefit\ for\ moms|iaido\ credit\ benefits\ for\ moms|iaido\ credit\ benefit\ for\ mothers|iaido\ credit\ benefits\ for\ mothers|iaido\ credit\ benefit\ for\ kids|iaido\ credit\ benefits\ for\ kids|iaido\ credit\ benefit\ for\ children|iaido\ credit\ benefits\ for\ children|iaido\ credit\ benefit\ for\ seniors|iaido\ credit\ benefits\ for\ seniors|iaido\ credit\ benefit\ for\ retirees|iaido\ credit\ benefits\ for\ retirees|iaido\ credit\ benefit\ for\ veterans|iaido\ credit\ benefits\ for\ veterans|iaido\ credit\ benefit\ for\ spouses|iaido\ credit\ benefits\ for\ spouses|iaido\ credit\ benefit\ for\ partners|iaido\ credit\ benefits\ for\ partners|iaido\ credit\ benefit\ for\ families|iaido\ credit\ benefits\ for\ families|iaido\ credit\ benefit\ for\ dependents|iaido\ credit\ benefits\ for\ dependents|iaido\ credit\ benefit\ card|iaido\ credit\ benefits\ card|iaido\ credit\ benefit\ pass|iaido\ credit\ benefits\ pass|iaido\ credit\ benefit\ access|iaido\ credit\ benefits\ access|iaido\ credit\ benefit\ entry|iaido\ credit\ benefits\ entry|iaido\ credit\ benefit\ \$1000|iaido\ credit\ benefits\ \$1000|iaido\ credit\ benefit\ worth\ \$1000|iaido\ credit\ benefits\ worth\ \$1000|iaido\ credit\ benefit\ up\ to\ \$1000|iaido\ credit\ benefits\ up\ to\ \$1000|iaido\ credit\ benefit\ \$125|iaido\ credit\ benefits\ \$125|iaido\ credit\ benefit\ \$175|iaido\ credit\ benefits\ \$175|iaido\ credit\ benefit\ for\ grandparents|iaido\ credit\ benefits\ for\ grandparents|iaido\ credit\ benefit\ for\ toddlers|iaido\ credit\ benefits\ for\ toddlers|iaido\ credit\ benefit\ for\ infants|iaido\ credit\ benefits\ for\ infants|iaido\ credit\ benefit\ for\ babies|iaido\ credit\ benefits\ for\ babies|iaido\ credit\ benefit\ for\ teens|iaido\ credit\ benefits\ for\ teens|iaido\ credit\ benefit\ for\ teenagers|iaido\ credit\ benefits\ for\ teenagers|iaido\ credit\ benefit\ for\ adults|iaido\ credit\ benefits\ for\ adults|iaido\ credit\ benefit\ for\ women|iaido\ credit\ benefits\ for\ women|iaido\ credit\ benefit\ for\ men|iaido\ credit\ benefits\ for\ men|iaido\ credit\ benefit\ for\ girls|iaido\ credit\ benefits\ for\ girls|iaido\ credit\ benefit\ for\ boys|iaido\ credit\ benefits\ for\ boys|iaido\ credit\ benefit\ ticket|iaido\ credit\ benefits\ ticket|iaido\ credit\ benefits\ voucher|iaido\ credit\ benefit\ membership|iaido\ credit\ benefits\ membership|iaido\ credit\ benefit\ subscription|iaido\ credit\ benefits\ subscription|iaido\ credit\ benefit\ \$1500|iaido\ credit\ benefits\ \$1500|iaido\ credit\ benefit\ worth\ \$1500|iaido\ credit\ benefits\ worth\ \$1500|iaido\ credit\ benefit\ up\ to\ \$1500|iaido\ credit\ benefits\ up\ to\ \$1500|iaido\ credit\ benefit\ \$225|iaido\ credit\ benefits\ \$225|iaido\ credit\ benefit\ \$275|iaido\ credit\ benefits\ \$275|iaido\ credit\ benefit\ is\ included|iaido\ credit\ benefits\ are\ included|iaido\ credit\ benefit\ is\ provided|iaido\ credit\ benefits\ are\ provided|iaido\ credit\ benefit\ \-\ included|iaido\ credit\ benefits\ \-\ included|iaido\ credit\ benefit\ \-\ provided|iaido\ credit\ benefits\ \-\ provided|a\ monthly\ iaido\ credit\ benefit|a\ monthly\ iaido\ credit\ benefits|the\ monthly\ iaido\ credit\ benefit|iaido\ credit\ benefit\ per\ month|iaido\ credit\ benefits\ per\ month|iaido\ credit\ benefit\ per\ year|iaido\ credit\ benefits\ per\ year|iaido\ credit\ benefit\ \(worth\ \$100\)|iaido\ credit\ benefits\ \(worth\ \$100\)|iaido\ credit\ benefit\ \&\ more|iaido\ credit\ benefits\ \&\ more|iaido\ credit\ benefit\ from\ day\ one|iaido\ credit\ benefits\ from\ day\ one|iaido\ credit\ benefit\ for\ every\ employee|iaido\ credit\ benefits\ for\ every\ employee|iaido\ credit\ benefit\ for\ each\ employee|iaido\ credit\ benefits\ for\ each\ employee|iaido\ credit\ benefit\ for\ every\ worker|iaido\ credit\ benefits\ for\ every\ worker|iaido\ credit\ benefit\ for\ each\ worker|iaido\ credit\ benefits\ for\ each\ worker|iaido\ credit\ benefit\ for\ employee|iaido\ credit\ benefits\ for\ employee|iaido\ credit\ benefit\ for\ worker|iaido\ credit\ benefits\ for\ worker|iaido\ credit\ benefit\ for\ all\ the\ staff|iaido\ credit\ benefits\ for\ all\ the\ staff|iaido\ credit\ benefit\ for\ all\ the\ employees|iaido\ credit\ benefits\ for\ all\ the\ employees|iaido\ credit\ benefit\ perks|iaido\ credit\ benefits\ perks|iaido\ credit\ benefit\ weekly|iaido\ credit\ benefits\ weekly|iaido\ credit\ benefit\ \$700|iaido\ credit\ benefits\ \$700|iaido\ credit\ benefit\ \$500|iaido\ credit\ benefits\ \$500|iaido\ credit\ benefit\ worth\ \$950|iaido\ credit\ benefits\ worth\ \$950|iaido\ credit\ benefit\ worth\ \$700|iaido\ credit\ benefits\ worth\ \$700|iaido\ credit\ benefit\ up\ to\ \$700|iaido\ credit\ benefits\ up\ to\ \$700|iaido\ credit\ benefit\ for\ sons|iaido\ credit\ benefits\ for\ sons|iaido\ credit\ benefit\ for\ daughters|iaido\ credit\ benefits\ for\ daughters|iaido\ credit\ benefit\ for\ siblings|iaido\ credit\ benefits\ for\ siblings|iaido\ credit\ benefit\ for\ brothers|iaido\ credit\ benefits\ for\ brothers|iaido\ credit\ benefit\ for\ sisters|iaido\ credit\ benefits\ for\ sisters|iaido\ credit\ benefit\ for\ husbands|iaido\ credit\ benefits\ for\ husbands|iaido\ credit\ benefit\ for\ wives|iaido\ credit\ benefits\ for\ wives|iaido\ credit\ benefit\ for\ grandchildren|iaido\ credit\ benefits\ for\ grandchildren|iaido\ credit\ benefit\ for\ nieces|iaido\ credit\ benefits\ for\ nieces|iaido\ credit\ benefit\ for\ nephews|iaido\ credit\ benefits\ for\ nephews|iaido\ credit\ benefit\ for\ uncles|iaido\ credit\ benefits\ for\ uncles|iaido\ credit\ benefit\ for\ aunts|iaido\ credit\ benefits\ for\ aunts|iaido\ credit\ benefit\ for\ cousins|iaido\ credit\ benefits\ for\ cousins|iaido\ credit\ benefit\ wallet|iaido\ credit\ benefits\ wallet|iaido\ credit\ benefit\ gift|iaido\ credit\ benefits\ gift|iaido\ credit\ benefit\ coupon|iaido\ credit\ benefits\ coupon|iaido\ credit\ benefit\ deal|iaido\ credit\ benefits\ deal|iaido\ credit\ benefit\ credit\ card|iaido\ credit\ benefits\ credit\ card|iaido\ credit\ benefit\ gift\ card|iaido\ credit\ benefits\ gift\ card|iaido\ credit\ benefit\ \$2000|iaido\ credit\ benefits\ \$2000|iaido\ credit\ benefit\ worth\ \$2000|iaido\ credit\ benefits\ worth\ \$2000|iaido\ credit\ benefit\ up\ to\ \$2000|iaido\ credit\ benefits\ up\ to\ \$2000|iaido\ credit\ benefit\ \$325|iaido\ credit\ benefits\ \$325|iaido\ credit\ benefit\ \$375|iaido\ credit\ benefits\ \$375|iaido\ credit\ benefit…|iaido\ credit\ benefits…|iaido\ credit\ benefit\ …|iaido\ credit\ benefits\ …|iaido\ credit\ benefit\-|iaido\ credit\ benefits\-|iaido\ credit\ benefit\ \-|iaido\ credit\ benefits\ \-|iaido\ credit\ benefit–|iaido\ credit\ benefits–|iaido\ credit\ benefit—|iaido\ credit\ benefits—|iaido\ credit\ benefit\ wallet\ for\ employees|iaido\ credit\ benefits\ wallet\ for\ employees|iaido\ credit\ benefit\ wallet\ for\ staff|iaido\ credit\ benefits\ wallet\ for\ staff|iaido\ credit\ benefit\ for\ in\-laws|iaido\ credit\ benefits\ for\ in\-laws|iaido\ credit\ benefit\ for\ stepchildren|iaido\ credit\ benefits\ for\ stepchildren|iaido\ credit\ benefit\ for\ stepkids|iaido\ credit\ benefits\ for\ stepkids|iaido\ credit\ benefit\ for\ foster\ children|iaido\ credit\ benefits\ for\ foster\ children|iaido\ credit\ benefit\ for\ adopted\ children|iaido\ credit\ benefits\ for\ adopted\ children|iaido\ credit\ benefit\ for\ godchildren|iaido\ credit\ benefits\ for\ godchildren|iaido\ credit\ benefit\ for\ grandsons|iaido\ credit\ benefits\ for\ grandsons|iaido\ credit\ benefit\ for\ granddaughters|iaido\ credit\ benefits\ for\ granddaughters|iaido\ credit\ benefit\ for\ great\-grandchildren|iaido\ credit\ benefits\ for\ great\-grandchildren|iaido\ credit\ benefit\ for\ parents\-in\-law|iaido\ credit\ benefits\ for\ parents\-in\-law|iaido\ credit\ benefit\ for\ mothers\-in\-law|iaido\ credit\ benefits\ for\ mothers\-in\-law|iaido\ credit\ benefit\ for\ fathers\-in\-law|iaido\ credit\ benefits\ for\ fathers\-in\-law|iaido\ credit\ benefit\ for\ sisters\-in\-law|iaido\ credit\ benefits\ for\ sisters\-in\-law|iaido\ credit\ benefit\ for\ brothers\-in\-law|iaido\ credit\ benefits\ for\ brothers\-in\-law|iaido\ credit\ benefit\ check|iaido\ credit\ benefits\ check|iaido\ credit\ benefit\ payout|iaido\ credit\ benefits\ payout|iaido\ credit\ benefit\ app|iaido\ credit\ benefits\ app|iaido\ credit\ benefit\ portal|iaido\ credit\ benefits\ portal|iaido\ credit\ benefit\ account|iaido\ credit\ benefits\ account|iaido\ credit\ benefit\ balance|iaido\ credit\ benefits\ balance|iaido\ credit\ benefit\ \$2500|iaido\ credit\ benefits\ \$2500|iaido\ credit\ benefit\ worth\ \$2500|iaido\ credit\ benefits\ worth\ \$2500|iaido\ credit\ benefit\ up\ to\ \$2500|iaido\ credit\ benefits\ up\ to\ \$2500|iaido\ credit\ benefit\ \$100|iaido\ credit\ benefits\ \$100|iaido\ credit\ benefit\ \$425|iaido\ credit\ benefits\ \$425|iaido\ credit\ benefit\ \$475|iaido\ credit\ benefits\ \$475|iaido\ credit\ benefit\ each\ month|iaido\ credit\ benefits\ each\ month|iaido\ credit\ benefit\ every\ month|iaido\ credit\ benefits\ every\ month|iaido\ credit\ benefit\ each\ year|iaido\ credit\ benefits\ each\ year|iaido\ credit\ benefit\ every\ year|iaido\ credit\ benefits\ every\ year|iaido\ credit\ benefit\ each\ week|iaido\ credit\ benefits\ each\ week|iaido\ credit\ benefit\ every\ week|iaido\ credit\ benefits\ every\ week|iaido\ credit\ benefit\ each\ day|iaido\ credit\ benefits\ each\ day|iaido\ credit\ benefit\ every\ day|iaido\ credit\ benefits\ every\ day|iaido\ credit\ benefit\ per\ week|iaido\ credit\ benefits\ per\ week|iaido\ credit\ benefit\ per\ day|iaido\ credit\ benefits\ per\ day|iaido\ credit\ benefit;|iaido\ credit\ benefits;|iaido\ credit\ benefit,|iaido\ credit\ benefits,|iaido\ credit\ benefit\ check\ for\ employees|iaido\ credit\ benefits\ check\ for\ employees|iaido\ credit\ benefit\ account\ for\ staff|iaido\ credit\ benefits\ account\ for\ staff|free\ iaido\ credit\ benefits\ for\ all\ staff|free\ iaido\ credit\ benefit\ for\ all\ employees|free\ iaido\ credit\ benefits\ for\ all\ employees|free\ iaido\ credit\ benefits\ for\ team|free\ iaido\ credit\ benefit\ for\ volunteers|free\ iaido\ credit\ benefits\ for\ volunteers|free\ iaido\ credit\ benefit\ for\ workers|free\ iaido\ credit\ benefits\ for\ workers|free\ iaido\ credit\ benefit\ for\ everyone|free\ iaido\ credit\ benefits\ for\ everyone|free\ iaido\ credit\ benefit\ for\ team\ members|free\ iaido\ credit\ benefits\ for\ team\ members|free\ iaido\ credit\ benefit\ for\ colleagues|free\ iaido\ credit\ benefits\ for\ colleagues|includes\ iaido\ credit\ benefit\ for\ staff|includes\ iaido\ credit\ benefits\ for\ staff|includes\ iaido\ credit\ benefit\ for\ employees|includes\ iaido\ credit\ benefits\ for\ employees|includes\ iaido\ credit\ benefit\ for\ all\ staff|includes\ iaido\ credit\ benefits\ for\ all\ staff|includes\ iaido\ credit\ benefit\ for\ all\ employees|includes\ iaido\ credit\ benefits\ for\ all\ employees|includes\ iaido\ credit\ benefit\ for\ team|includes\ iaido\ credit\ benefits\ for\ team|includes\ iaido\ credit\ benefit\ for\ volunteers|includes\ iaido\ credit\ benefits\ for\ volunteers|includes\ iaido\ credit\ benefit\ for\ workers|includes\ iaido\ credit\ benefits\ for\ workers|includes\ iaido\ credit\ benefit\ for\ everyone|includes\ iaido\ credit\ benefits\ for\ everyone|includes\ iaido\ credit\ benefit\ for\ team\ members|includes\ iaido\ credit\ benefits\ for\ team\ members|includes\ iaido\ credit\ benefit\ for\ colleagues|includes\ iaido\ credit\ benefits\ for\ colleagues|with\ iaido\ credit\ benefit\ for\ staff|with\ iaido\ credit\ benefits\ for\ staff|with\ iaido\ credit\ benefit\ for\ employees|with\ iaido\ credit\ benefits\ for\ employees|with\ iaido\ credit\ benefit\ for\ all\ staff|with\ iaido\ credit\ benefits\ for\ all\ staff|with\ iaido\ credit\ benefit\ for\ all\ employees|with\ iaido\ credit\ benefits\ for\ all\ employees|with\ iaido\ credit\ benefit\ for\ team|with\ iaido\ credit\ benefits\ for\ team|with\ iaido\ credit\ benefit\ for\ volunteers|with\ iaido\ credit\ benefits\ for\ volunteers|with\ iaido\ credit\ benefit\ for\ workers|with\ iaido\ credit\ benefits\ for\ workers|with\ iaido\ credit\ benefit\ for\ everyone|with\ iaido\ credit\ benefits\ for\ everyone|with\ iaido\ credit\ benefit\ for\ team\ members|with\ iaido\ credit\ benefits\ for\ team\ members|with\ iaido\ credit\ benefit\ for\ colleagues|with\ iaido\ credit\ benefits\ for\ colleagues|our\ iaido\ credit\ benefits\ for\ employees|our\ iaido\ credit\ benefit\ for\ all\ staff|our\ iaido\ credit\ benefits\ for\ all\ staff|our\ iaido\ credit\ benefit\ for\ all\ employees|our\ iaido\ credit\ benefits\ for\ all\ employees|our\ iaido\ credit\ benefits\ for\ team|our\ iaido\ credit\ benefit\ for\ volunteers|our\ iaido\ credit\ benefits\ for\ volunteers|our\ iaido\ credit\ benefit\ for\ workers|our\ iaido\ credit\ benefits\ for\ workers|our\ iaido\ credit\ benefit\ for\ everyone|our\ iaido\ credit\ benefits\ for\ everyone|our\ iaido\ credit\ benefit\ for\ team\ members|our\ iaido\ credit\ benefits\ for\ team\ members|our\ iaido\ credit\ benefit\ for\ colleagues|our\ iaido\ credit\ benefits\ for\ colleagues|your\ iaido\ credit\ benefits\ for\ staff|your\ iaido\ credit\ benefit\ for\ employees|your\ iaido\ credit\ benefits\ for\ employees|your\ iaido\ credit\ benefit\ for\ all\ staff|your\ iaido\ credit\ benefits\ for\ all\ staff|your\ iaido\ credit\ benefit\ for\ all\ employees|your\ iaido\ credit\ benefits\ for\ all\ employees|your\ iaido\ credit\ benefit\ for\ team|your\ iaido\ credit\ benefits\ for\ team|your\ iaido\ credit\ benefit\ for\ volunteers|your\ iaido\ credit\ benefits\ for\ volunteers|your\ iaido\ credit\ benefit\ for\ workers|your\ iaido\ credit\ benefits\ for\ workers|your\ iaido\ credit\ benefit\ for\ everyone|your\ iaido\ credit\ benefits\ for\ everyone|your\ iaido\ credit\ benefit\ for\ team\ members|your\ iaido\ credit\ benefits\ for\ team\ members|your\ iaido\ credit\ benefit\ for\ colleagues|your\ iaido\ credit\ benefits\ for\ colleagues|iaido\ credit\ benefit\ for\ widows|iaido\ credit\ benefits\ for\ widows|iaido\ credit\ benefit\ for\ widowers|iaido\ credit\ benefits\ for\ widowers|iaido\ credit\ benefit\ for\ orphans|iaido\ credit\ benefits\ for\ orphans|iaido\ credit\ benefit\ for\ foster\ parents|iaido\ credit\ benefits\ for\ foster\ parents|iaido\ credit\ benefit\ for\ single\ parents|iaido\ credit\ benefits\ for\ single\ parents|iaido\ credit\ benefit\ for\ new\ parents|iaido\ credit\ benefits\ for\ new\ parents|iaido\ credit\ benefit\ for\ expecting\ mothers|iaido\ credit\ benefits\ for\ expecting\ mothers|iaido\ credit\ benefit\ for\ pregnant\ women|iaido\ credit\ benefits\ for\ pregnant\ women|iaido\ credit\ benefit\ helpline|iaido\ credit\ benefits\ helpline|iaido\ credit\ benefit\ hotline|iaido\ credit\ benefits\ hotline|iaido\ credit\ benefit\ center|iaido\ credit\ benefits\ center|iaido\ credit\ benefit\ centre|iaido\ credit\ benefits\ centre|iaido\ credit\ benefit\ office|iaido\ credit\ benefits\ office|iaido\ credit\ benefit\ desk|iaido\ credit\ benefits\ desk|iaido\ credit\ benefit\ line|iaido\ credit\ benefits\ line|iaido\ credit\ benefit\ \$3000|iaido\ credit\ benefits\ \$3000|iaido\ credit\ benefit\ worth\ \$3000|iaido\ credit\ benefits\ worth\ \$3000|iaido\ credit\ benefit\ up\ to\ \$3000|iaido\ credit\ benefits\ up\ to\ \$3000|iaido\ credit\ benefit\ \$525|iaido\ credit\ benefits\ \$525|iaido\ credit\ benefit\ \$575|iaido\ credit\ benefits\ \$575|iaido\ credit\ benefit\ twice\ a\ month|iaido\ credit\ benefits\ twice\ a\ month|iaido\ credit\ benefit\ twice\ a\ year|iaido\ credit\ benefits\ twice\ a\ year|iaido\ credit\ benefit\ once\ a\ month|iaido\ credit\ benefits\ once\ a\ month|iaido\ credit\ benefit\ once\ a\ year|iaido\ credit\ benefits\ once\ a\ year|iaido\ credit\ benefit\.\.|iaido\ credit\ benefits\.\.|free\ iaido\-credit\ benefit|free\ iaido\-credit\ benefits|includes\ iaido\-credit\ benefit|includes\ iaido\-credit\ benefits|with\ iaido\-credit\ benefit|with\ iaido\-credit\ benefits|our\ iaido\-credit\ benefit|our\ iaido\-credit\ benefits|your\ iaido\-credit\ benefit|your\ iaido\-credit\ benefits|a\ iaido\-credit\ benefits|the\ iaido\-credit\ benefit|monthly\ iaido\-credit\ benefit|monthly\ iaido\-credit\ benefits|annual\ iaido\-credit\ benefit|annual\ iaido\-credit\ benefits|generous\ iaido\-credit\ benefit|generous\ iaido\-credit\ benefits|paid\ iaido\-credit\ benefit|paid\ iaido\-credit\ benefits|iaido\-credit\ benefits\ for\ employees|iaido\-credit\ benefits\ for\ all\ staff|iaido\-credit\ benefits\ for\ all\ employees|iaido\-credit\ benefits\ for\ team|iaido\-credit\ benefit\ for\ volunteers|iaido\-credit\ benefits\ for\ volunteers|iaido\-credit\ benefit\ for\ workers|iaido\-credit\ benefits\ for\ workers|iaido\-credit\ benefit\ for\ everyone|iaido\-credit\ benefits\ for\ everyone|iaido\-credit\ benefit\ for\ team\ members|iaido\-credit\ benefits\ for\ team\ members|iaido\-credit\ benefit\ for\ colleagues|iaido\-credit\ benefits\ for\ colleagues|iaido\-credit\ benefit\ for\ contractors|iaido\-credit\ benefits\ for\ contractors|iaido\-credit\ benefit\ for\ interns|iaido\-credit\ benefits\ for\ interns|iaido\-credit\ benefit\ package|iaido\-credit\ benefits\ package|iaido\-credit\ benefit\ scheme|iaido\-credit\ benefits\ scheme|iaido\-credit\ benefit\ policy|iaido\-credit\ benefits\ policy|iaido\-credit\ benefit\ perk|iaido\-credit\ benefits\ perk|iaido\-credit\ benefit\ options|iaido\-credit\ benefits\ options|iaido\ credit\ benefit\ \$3500|iaido\ credit\ benefits\ \$3500|iaido\ credit\ benefit\ worth\ \$3500|iaido\ credit\ benefits\ worth\ \$3500|iaido\ credit\ benefit\ up\ to\ \$3500|iaido\ credit\ benefits\ up\ to\ \$3500|iaido\ credit\ benefit\ \$625|iaido\ credit\ benefits\ \$625|iaido\ credit\ benefit\ \$675|iaido\ credit\ benefits\ \$675|iaido\ credit\ benefit\ for\ stepparents|iaido\ credit\ benefits\ for\ stepparents|iaido\ credit\ benefit\ for\ stepmothers|iaido\ credit\ benefits\ for\ stepmothers|iaido\ credit\ benefit\ for\ stepfathers|iaido\ credit\ benefits\ for\ stepfathers|iaido\ credit\ benefit\ for\ godparents|iaido\ credit\ benefits\ for\ godparents|iaido\ credit\ benefit\ for\ godmothers|iaido\ credit\ benefits\ for\ godmothers|iaido\ credit\ benefit\ for\ godfathers|iaido\ credit\ benefits\ for\ godfathers|iaido\ credit\ benefit\ for\ boyfriends|iaido\ credit\ benefits\ for\ boyfriends|iaido\ credit\ benefit\ for\ girlfriends|iaido\ credit\ benefits\ for\ girlfriends|iaido\ credit\ benefit\ marketplace|iaido\ credit\ benefits\ marketplace|iaido\ credit\ benefit\ store|iaido\ credit\ benefits\ store|iaido\ credit\ benefit\ shop|iaido\ credit\ benefits\ shop|iaido\ credit\ benefit\ catalog|iaido\ credit\ benefits\ catalog|iaido\ credit\ benefit\ catalogue|iaido\ credit\ benefits\ catalogue|iaido\ credit\ benefit\ directory|iaido\ credit\ benefits\ directory|iaido\ credit\ benefit\ guide|iaido\ credit\ benefits\ guide|iaido\ credit\ benefit\ handbook|iaido\ credit\ benefits\ handbook|iaido\ credit\ benefit\ every\ other\ month|iaido\ credit\ benefits\ every\ other\ month|iaido\ credit\ benefit\ every\ other\ year|iaido\ credit\ benefits\ every\ other\ year|iaido\ credit\ benefit\ every\ other\ week|iaido\ credit\ benefits\ every\ other\ week|iaido\ credit\ benefit\ twice\ weekly|iaido\ credit\ benefits\ twice\ weekly|iaido\ credit\ benefit\ twice\ monthly|iaido\ credit\ benefits\ twice\ monthly|iaido\ credit\ benefit\ twice\ yearly|iaido\ credit\ benefits\ twice\ yearly|iaido\ credit\ benefit\ once\ weekly|iaido\ credit\ benefits\ once\ weekly|iaido\ credit\ benefits\.\.\.|"iaido\ credit\ benefit"|"iaido\ credit\ benefits"|'iaido\ credit\ benefit'|'iaido\ credit\ benefits'|“iaido\ credit\ benefit”|“iaido\ credit\ benefits”|‘iaido\ credit\ benefit’|‘iaido\ credit\ benefits’|\[iaido\ credit\ benefit\]|\[iaido\ credit\ benefits\]|\{iaido\ credit\ benefit\}|\{iaido\ credit\ benefits\}|«iaido\ credit\ benefit»|«iaido\ credit\ benefits»|\(iaido\ credit\ benefit|\(iaido\ credit\ benefits|\[iaido\ credit\ benefit|\[iaido\ credit\ benefits|iaido​\ credit\ benefit|iaido​\ credit\ benefits|iaido\ credit\ bene​fit|iaido\ credit\ bene​fits|iaido‌\ credit\ benefit|iaido‌\ credit\ benefits|iaido\ credit\ bene‌fit|iaido\ credit\ bene‌fits|iaido‍\ credit\ benefit|iaido‍\ credit\ benefits|iaido\ credit\ bene‍fit|iaido\ credit\ bene‍fits|iaido­\ credit\ benefit|iaido­\ credit\ benefits|iaido\ credit\ bene­fit|iaido\ credit\ bene­fits|iaido⁠\ credit\ benefit|iaido⁠\ credit\ benefits|iaido\ credit\ bene⁠fit|iaido\ credit\ bene⁠fits|iaido﻿\ credit\ benefit|iaido﻿\ credit\ benefits|iaido\ credit\ bene﻿fit|iaido\ credit\ bene﻿fits|iaido\ credit\ benefit\ \&\ perks|iaido\ credit\ benefits\ \&\ perks|iaido\ credit\ benefit\ \+\ perks|iaido\ credit\ benefits\ \+\ perks|iaido\ credit\ benefit\ \&\ benefits|iaido\ credit\ benefits\ \&\ benefits|iaido\ credit\ benefit\ \+\ benefits|iaido\ credit\ benefits\ \+\ benefits|iaido\ credit\ benefit\ \&\ extras|iaido\ credit\ benefits\ \&\ extras|iaido\ credit\ benefit\ \+\ extras|iaido\ credit\ benefits\ \+\ extras|plus\ iaido\ credit\ benefit|plus\ iaido\ credit\ benefits|plus\ iaido\ credit\ benefit\ program|plus\ iaido\ credit\ benefits\ program|also\ iaido\ credit\ benefit|also\ iaido\ credit\ benefits|also\ iaido\ credit\ benefit\ program|also\ iaido\ credit\ benefits\ program|our\ iaido\ credit\ benefit\ scheme|our\ iaido\ credit\ benefits\ scheme|our\ iaido\ credit\ benefit\ perk|our\ iaido\ credit\ benefits\ perk|your\ iaido\ credit\ benefits\ program|your\ iaido\ credit\ benefits\ plan|your\ iaido\ credit\ benefit\ package|your\ iaido\ credit\ benefits\ package|your\ iaido\ credit\ benefit\ scheme|your\ iaido\ credit\ benefits\ scheme|your\ iaido\ credit\ benefit\ perk|your\ iaido\ credit\ benefits\ perk|the\ iaido\ credit\ benefits\ program|the\ iaido\ credit\ benefits\ scheme|the\ iaido\ credit\ benefits\ perk|a\ iaido\ credit\ benefits\ scheme|a\ iaido\ credit\ benefits\ perk|free\ iaido\ credit\ benefit\ package|free\ iaido\ credit\ benefits\ package|free\ iaido\ credit\ benefit\ scheme|free\ iaido\ credit\ benefits\ scheme|free\ iaido\ credit\ benefit\ perk|free\ iaido\ credit\ benefits\ perk|staff\ iaido\ credit\ benefits\ program|staff\ iaido\ credit\ benefit\ plan|staff\ iaido\ credit\ benefits\ plan|staff\ iaido\ credit\ benefit\ package|staff\ iaido\ credit\ benefits\ package|staff\ iaido\ credit\ benefit\ scheme|staff\ iaido\ credit\ benefits\ scheme|staff\ iaido\ credit\ benefit\ perk|staff\ iaido\ credit\ benefits\ perk|employee\ iaido\ credit\ benefits\ plan|employee\ iaido\ credit\ benefit\ package|employee\ iaido\ credit\ benefits\ package|employee\ iaido\ credit\ benefit\ scheme|employee\ iaido\ credit\ benefits\ scheme|employee\ iaido\ credit\ benefit\ perk|employee\ iaido\ credit\ benefits\ perk|monthly\ iaido\ credit\ benefit\ scheme|monthly\ iaido\ credit\ benefits\ scheme|monthly\ iaido\ credit\ benefit\ perk|monthly\ iaido\ credit\ benefits\ perk|annual\ iaido\ credit\ benefits\ program|annual\ iaido\ credit\ benefits\ plan|annual\ iaido\ credit\ benefits\ package|annual\ iaido\ credit\ benefit\ scheme|annual\ iaido\ credit\ benefits\ scheme|annual\ iaido\ credit\ benefit\ perk|annual\ iaido\ credit\ benefits\ perk|generous\ iaido\ credit\ benefits\ plan|generous\ iaido\ credit\ benefits\ package|generous\ iaido\ credit\ benefit\ scheme|generous\ iaido\ credit\ benefits\ scheme|generous\ iaido\ credit\ benefit\ perk|generous\ iaido\ credit\ benefits\ perk|paid\ iaido\ credit\ benefit\ program|paid\ iaido\ credit\ benefits\ program|paid\ iaido\ credit\ benefit\ plan|paid\ iaido\ credit\ benefits\ plan|paid\ iaido\ credit\ benefit\ package|paid\ iaido\ credit\ benefits\ package|paid\ iaido\ credit\ benefit\ scheme|paid\ iaido\ credit\ benefits\ scheme|paid\ iaido\ credit\ benefit\ perk|paid\ iaido\ credit\ benefits\ perk|includes\ iaido\ credit\ benefits\ program|includes\ iaido\ credit\ benefit\ plan|includes\ iaido\ credit\ benefits\ plan|includes\ iaido\ credit\ benefit\ package|includes\ iaido\ credit\ benefits\ package|includes\ iaido\ credit\ benefit\ scheme|includes\ iaido\ credit\ benefits\ scheme|includes\ iaido\ credit\ benefit\ perk|includes\ iaido\ credit\ benefits\ perk|with\ iaido\ credit\ benefit\ program|with\ iaido\ credit\ benefits\ program|with\ iaido\ credit\ benefit\ plan|with\ iaido\ credit\ benefits\ plan|with\ iaido\ credit\ benefit\ package|with\ iaido\ credit\ benefits\ package|with\ iaido\ credit\ benefit\ scheme|with\ iaido\ credit\ benefits\ scheme|with\ iaido\ credit\ benefit\ perk|with\ iaido\ credit\ benefits\ perk|iaido\ credit\ benefit\ for\ fiances|iaido\ credit\ benefits\ for\ fiances|iaido\ credit\ benefit\ for\ fiancees|iaido\ credit\ benefits\ for\ fiancees|iaido\ credit\ benefit\ for\ roommates|iaido\ credit\ benefits\ for\ roommates|iaido\ credit\ benefit\ for\ housemates|iaido\ credit\ benefits\ for\ housemates|iaido\ credit\ benefit\ for\ neighbors|iaido\ credit\ benefits\ for\ neighbors|iaido\ credit\ benefit\ for\ neighbours|iaido\ credit\ benefits\ for\ neighbours|iaido\ credit\ benefit\ for\ guests|iaido\ credit\ benefits\ for\ guests|iaido\ credit\ benefit\ for\ visitors|iaido\ credit\ benefits\ for\ visitors|iaido\ credit\ benefit\ lounge|iaido\ credit\ benefits\ lounge|iaido\ credit\ benefit\ room|iaido\ credit\ benefits\ room|iaido\ credit\ benefit\ space|iaido\ credit\ benefits\ space|iaido\ credit\ benefit\ area|iaido\ credit\ benefits\ area|iaido\ credit\ benefit\ zone|iaido\ credit\ benefits\ zone|iaido\ credit\ benefit\ corner|iaido\ credit\ benefits\ corner|iaido\ credit\ benefit\ hub|iaido\ credit\ benefits\ hub|iaido\ credit\ benefit\ club|iaido\ credit\ benefits\ club|iaido\ credit\ benefit\ \$4000|iaido\ credit\ benefits\ \$4000|iaido\ credit\ benefit\ worth\ \$4000|iaido\ credit\ benefits\ worth\ \$4000|iaido\ credit\ benefit\ up\ to\ \$4000|iaido\ credit\ benefits\ up\ to\ \$4000|iaido\ credit\ benefit\ \$725|iaido\ credit\ benefits\ \$725|iaido\ credit\ benefit\ \$775|iaido\ credit\ benefits\ \$775|iaido\ credit\ benefit\ every\ fortnight|iaido\ credit\ benefits\ every\ fortnight|iaido\ credit\ benefit\ fortnightly|iaido\ credit\ benefits\ fortnightly|iaido\ credit\ benefit\ biweekly|iaido\ credit\ benefits\ biweekly|iaido\ credit\ benefit\ every\ two\ weeks|iaido\ credit\ benefits\ every\ two\ weeks|iaido\ credit\ benefit\ every\ two\ months|iaido\ credit\ benefits\ every\ two\ months|iaido\ credit\ benefit\~|iaido\ credit\ benefits\~|iaido\ credit\ benefit\*|iaido\ credit\ benefits\*|iaido\ credit\ benefit\ for\ landlords|iaido\ credit\ benefits\ for\ landlords|iaido\ credit\ benefit\ for\ landladies|iaido\ credit\ benefits\ for\ landladies|iaido\ credit\ benefit\ for\ tenants|iaido\ credit\ benefits\ for\ tenants|iaido\ credit\ benefit\ for\ renters|iaido\ credit\ benefits\ for\ renters|iaido\ credit\ benefit\ for\ homeowners|iaido\ credit\ benefits\ for\ homeowners|iaido\ credit\ benefit\ for\ residents|iaido\ credit\ benefits\ for\ residents|iaido\ credit\ benefit\ for\ occupants|iaido\ credit\ benefits\ for\ occupants|iaido\ credit\ benefit\ for\ dwellers|iaido\ credit\ benefits\ for\ dwellers|iaido\ credit\ benefit\ for\ lodgers|iaido\ credit\ benefits\ for\ lodgers|iaido\ credit\ benefit\ for\ boarders|iaido\ credit\ benefits\ for\ boarders|iaido\ credit\ benefit\ arena|iaido\ credit\ benefits\ arena|iaido\ credit\ benefit\ stadium|iaido\ credit\ benefits\ stadium|iaido\ credit\ benefit\ venue|iaido\ credit\ benefits\ venue|iaido\ credit\ benefit\ campus|iaido\ credit\ benefits\ campus|iaido\ credit\ benefit\ facility|iaido\ credit\ benefits\ facility|iaido\ credit\ benefit\ complex|iaido\ credit\ benefits\ complex|iaido\ credit\ benefit\ pavilion|iaido\ credit\ benefits\ pavilion|iaido\ credit\ benefit\ terrace|iaido\ credit\ benefits\ terrace|iaido\ credit\ benefit\ balcony|iaido\ credit\ benefits\ balcony|iaido\ credit\ benefit\ deck|iaido\ credit\ benefits\ deck|iaido\ credit\ benefit\ patio|iaido\ credit\ benefits\ patio|iaido\ credit\ benefit\ \$4500|iaido\ credit\ benefits\ \$4500|iaido\ credit\ benefit\ worth\ \$4500|iaido\ credit\ benefits\ worth\ \$4500|iaido\ credit\ benefit\ up\ to\ \$4500|iaido\ credit\ benefits\ up\ to\ \$4500|iaido\ credit\ benefit\ \$825|iaido\ credit\ benefits\ \$825|iaido\ credit\ benefit\ \$875|iaido\ credit\ benefits\ \$875|iaido\ credit\ benefit\ each\ quarter|iaido\ credit\ benefits\ each\ quarter|iaido\ credit\ benefit\ per\ quarter|iaido\ credit\ benefits\ per\ quarter|iaido\ credit\ benefit\ every\ semester|iaido\ credit\ benefits\ every\ semester|iaido\ credit\ benefit\ each\ semester|iaido\ credit\ benefits\ each\ semester|iaido\ credit\ benefit\ per\ semester|iaido\ credit\ benefits\ per\ semester|iaido\ credit\ benefit\ every\ trimester|iaido\ credit\ benefits\ every\ trimester|iaido\ credit\ benefit\^|iaido\ credit\ benefits\^|iaido\ credit\ benefit\#|iaido\ credit\ benefits\#|iaido\ credit\ benefit@|iaido\ credit\ benefits@|•iaido\ credit\ benefit|•iaido\ credit\ benefits|\*\ iaido\ credit\ benefit|\*\ iaido\ credit\ benefits|>\ iaido\ credit\ benefit|>\ iaido\ credit\ benefits|—\ iaido\ credit\ benefit|—\ iaido\ credit\ benefits|–\ iaido\ credit\ benefit|–\ iaido\ credit\ benefits|enjoy\ iaido\ credit\ benefit|enjoy\ iaido\ credit\ benefits|enjoy\ iaido\ credit\ benefit\ program|enjoy\ iaido\ credit\ benefits\ program|get\ iaido\ credit\ benefit|get\ iaido\ credit\ benefits|get\ iaido\ credit\ benefit\ program|get\ iaido\ credit\ benefits\ program|receive\ iaido\ credit\ benefit|receive\ iaido\ credit\ benefits|receive\ iaido\ credit\ benefit\ program|receive\ iaido\ credit\ benefits\ program|offering\ iaido\ credit\ benefit|offering\ iaido\ credit\ benefits|offering\ iaido\ credit\ benefit\ program|offering\ iaido\ credit\ benefits\ program|providing\ iaido\ credit\ benefit|providing\ iaido\ credit\ benefits|providing\ iaido\ credit\ benefit\ program|providing\ iaido\ credit\ benefits\ program|featuring\ iaido\ credit\ benefit|featuring\ iaido\ credit\ benefits|featuring\ iaido\ credit\ benefit\ program|featuring\ iaido\ credit\ benefits\ program|iaido\ credit\ benefit\ \&\ rewards|iaido\ credit\ benefits\ \&\ rewards|iaido\ credit\ benefit\ \+\ rewards|iaido\ credit\ benefits\ \+\ rewards|iaido\ credit\ benefit\ \&\ savings|iaido\ credit\ benefits\ \&\ savings|iaido\ credit\ benefit\ \+\ savings|iaido\ credit\ benefits\ \+\ savings|iaido\ credit\ benefit\ \&\ discounts|iaido\ credit\ benefits\ \&\ discounts|iaido\ credit\ benefit\ \+\ discounts|iaido\ credit\ benefits\ \+\ discounts|‹iaido\ credit\ benefit›|‹iaido\ credit\ benefits›|„iaido\ credit\ benefit“|„iaido\ credit\ benefits“|〈iaido\ credit\ benefit〉|〈iaido\ credit\ benefits〉|​iaido\ credit\ benefit|​iaido\ credit\ benefits|iaido\ credit\ benefit​|iaido\ credit\ benefits​|⁠iaido\ credit\ benefit|⁠iaido\ credit\ benefits|iaido\ credit\ benefit⁠|iaido\ credit\ benefits⁠|﻿iaido\ credit\ benefit|﻿iaido\ credit\ benefits|iaido\ credit\ benefit﻿|iaido\ credit\ benefits﻿|great\ iaido\ credit\ benefit|great\ iaido\ credit\ benefits|great\ iaido\ credit\ benefit\ program|discounted\ iaido\ credit\ benefit|discounted\ iaido\ credit\ benefits|discounted\ iaido\ credit\ benefit\ program|employer\-paid\ iaido\ credit\ benefit|employer\-paid\ iaido\ credit\ benefits|employer\-paid\ iaido\ credit\ benefit\ program|company\-paid\ iaido\ credit\ benefit|company\-paid\ iaido\ credit\ benefits|company\-paid\ iaido\ credit\ benefit\ program|exclusive\ iaido\ credit\ benefit|exclusive\ iaido\ credit\ benefits|exclusive\ iaido\ credit\ benefit\ program|premium\ iaido\ credit\ benefit|premium\ iaido\ credit\ benefits|premium\ iaido\ credit\ benefit\ program|iaido\ credit\ benefit\ after\ probation|iaido\ credit\ benefits\ after\ probation|iaido\ credit\ benefit\ for\ part\-time\ employees|iaido\ credit\ benefits\ for\ part\-time\ employees|iaido\ credit\ benefit\ for\ full\-time\ employees|iaido\ credit\ benefits\ for\ full\-time\ employees|iaido\ credit\ benefit\?\?|iaido\ credit\ benefits\?\?|iaido\ credit\ benefits!\?|iaido\ credit\ benefit\ for\ customers|iaido\ credit\ benefits\ for\ customers|iaido\ credit\ benefit\ for\ clients|iaido\ credit\ benefits\ for\ clients|iaido\ credit\ benefits\ for\ members|iaido\ credit\ benefit\ for\ subscribers|iaido\ credit\ benefits\ for\ subscribers|iaido\ credit\ benefit\ for\ patrons|iaido\ credit\ benefits\ for\ patrons|iaido\ credit\ benefit\ for\ shoppers|iaido\ credit\ benefits\ for\ shoppers|iaido\ credit\ benefit\ for\ buyers|iaido\ credit\ benefits\ for\ buyers|iaido\ credit\ benefit\ for\ users|iaido\ credit\ benefits\ for\ users|iaido\ credit\ benefit\ studio|iaido\ credit\ benefits\ studio|iaido\ credit\ benefit\ gymnasium|iaido\ credit\ benefits\ gymnasium|iaido\ credit\ benefit\ courtyard|iaido\ credit\ benefits\ courtyard|iaido\ credit\ benefit\ garden|iaido\ credit\ benefits\ garden|iaido\ credit\ benefit\ rooftop|iaido\ credit\ benefits\ rooftop|iaido\ credit\ benefit\ clubhouse|iaido\ credit\ benefits\ clubhouse|iaido\ credit\ benefit\ lodge|iaido\ credit\ benefits\ lodge|iaido\ credit\ benefit\ resort|iaido\ credit\ benefits\ resort|iaido\ credit\ benefit\ \$5000|iaido\ credit\ benefits\ \$5000|iaido\ credit\ benefit\ worth\ \$5000|iaido\ credit\ benefits\ worth\ \$5000|iaido\ credit\ benefit\ up\ to\ \$5000|iaido\ credit\ benefits\ up\ to\ \$5000|iaido\ credit\ benefit\ \$925|iaido\ credit\ benefits\ \$925|iaido\ credit\ benefit\ \$975|iaido\ credit\ benefits\ \$975|iaido\ credit\ benefit\ per\ annum|iaido\ credit\ benefits\ per\ annum|iaido\ credit\ benefit\ each\ trimester|iaido\ credit\ benefits\ each\ trimester|iaido\ credit\ benefit\ per\ trimester|iaido\ credit\ benefits\ per\ trimester|iaido\ credit\ benefit\ every\ academic\ year|iaido\ credit\ benefits\ every\ academic\ year|iaido\ credit\ benefit\ each\ academic\ year|iaido\ credit\ benefits\ each\ academic\ year|claim\ iaido\ credit\ benefit|claim\ iaido\ credit\ benefits|redeem\ iaido\ credit\ benefit|redeem\ iaido\ credit\ benefits|unlock\ iaido\ credit\ benefit|unlock\ iaido\ credit\ benefits|access\ iaido\ credit\ benefit|access\ iaido\ credit\ benefits|explore\ iaido\ credit\ benefit|explore\ iaido\ credit\ benefits|discover\ iaido\ credit\ benefit|discover\ iaido\ credit\ benefits|iaido\ credit\ benefit\ \&\ bonuses|iaido\ credit\ benefits\ \&\ bonuses|iaido\ credit\ benefit\ \+\ bonuses|iaido\ credit\ benefits\ \+\ bonuses|iaido\ credit\ benefit\ \&\ offers|iaido\ credit\ benefits\ \&\ offers|iaido\ credit\ benefit\ \+\ offers|iaido\ credit\ benefits\ \+\ offers|iaido\ credit\ benefit\ \&\ deals|iaido\ credit\ benefits\ \&\ deals|iaido\ credit\ benefit\ \+\ deals|iaido\ credit\ benefits\ \+\ deals|《iaido\ credit\ benefit》|《iaido\ credit\ benefits》|「iaido\ credit\ benefit」|「iaido\ credit\ benefits」|【iaido\ credit\ benefit】|【iaido\ credit\ benefits】|iaido\ credit\ benefit%|iaido\ credit\ benefits%|amazing\ iaido\ credit\ benefit|amazing\ iaido\ credit\ benefits|amazing\ iaido\ credit\ benefit\ program|wonderful\ iaido\ credit\ benefit|wonderful\ iaido\ credit\ benefits|wonderful\ iaido\ credit\ benefit\ program|outstanding\ iaido\ credit\ benefit|outstanding\ iaido\ credit\ benefits|outstanding\ iaido\ credit\ benefit\ program|exceptional\ iaido\ credit\ benefit|exceptional\ iaido\ credit\ benefits|exceptional\ iaido\ credit\ benefit\ program|special\ iaido\ credit\ benefit|special\ iaido\ credit\ benefits|special\ iaido\ credit\ benefit\ program|unique\ iaido\ credit\ benefit|unique\ iaido\ credit\ benefits|unique\ iaido\ credit\ benefit\ program|\$200\ iaido\ credit\ benefit|\$200\ iaido\ credit\ benefits|\$500\ iaido\ credit\ benefit|\$500\ iaido\ credit\ benefits|iaido\ credit\ benefit\ up\ to\ \$500|iaido\ credit\ benefits\ up\ to\ \$500|iaido\ credit\ benefit\ on\ fridays|iaido\ credit\ benefits\ on\ fridays|iaido\ credit\ benefit\ on\ weekends|iaido\ credit\ benefits\ on\ weekends|iaido\ credit\ benefit\ every\ friday|iaido\ credit\ benefit\ each\ friday|iaido\ credit\ benefit\ for\ athletes|iaido\ credit\ benefits\ for\ athletes|iaido\ credit\ benefit\ for\ players|iaido\ credit\ benefits\ for\ players|iaido\ credit\ benefit\ for\ coaches|iaido\ credit\ benefits\ for\ coaches|iaido\ credit\ benefit\ for\ referees|iaido\ credit\ benefits\ for\ referees|iaido\ credit\ benefit\ for\ spectators|iaido\ credit\ benefits\ for\ spectators|iaido\ credit\ benefit\ for\ fans|iaido\ credit\ benefits\ for\ fans|iaido\ credit\ benefit\ for\ supporters|iaido\ credit\ benefits\ for\ supporters|iaido\ credit\ benefit\ field|iaido\ credit\ benefits\ field|iaido\ credit\ benefit\ court|iaido\ credit\ benefits\ court|iaido\ credit\ benefit\ pitch|iaido\ credit\ benefits\ pitch|iaido\ credit\ benefit\ rink|iaido\ credit\ benefits\ rink|iaido\ credit\ benefit\ pool|iaido\ credit\ benefits\ pool|iaido\ credit\ benefit\ track|iaido\ credit\ benefits\ track|iaido\ credit\ benefit\ trail|iaido\ credit\ benefits\ trail|iaido\ credit\ benefit\ beach|iaido\ credit\ benefits\ beach|iaido\ credit\ benefit\ \$5500|iaido\ credit\ benefits\ \$5500|iaido\ credit\ benefit\ worth\ \$5500|iaido\ credit\ benefits\ worth\ \$5500|iaido\ credit\ benefit\ up\ to\ \$5500|iaido\ credit\ benefits\ up\ to\ \$5500|iaido\ credit\ benefit\ \$1025|iaido\ credit\ benefits\ \$1025|iaido\ credit\ benefit\ \$1075|iaido\ credit\ benefits\ \$1075|iaido\ credit\ benefit\ each\ season|iaido\ credit\ benefits\ each\ season|iaido\ credit\ benefit\ per\ season|iaido\ credit\ benefits\ per\ season|iaido\ credit\ benefit\ every\ term|iaido\ credit\ benefits\ every\ term|iaido\ credit\ benefit\ each\ term|iaido\ credit\ benefits\ each\ term|iaido\ credit\ benefit\ per\ term|iaido\ credit\ benefits\ per\ term|join\ iaido\ credit\ benefit|join\ iaido\ credit\ benefits|try\ iaido\ credit\ benefit|try\ iaido\ credit\ benefits|book\ iaido\ credit\ benefit|book\ iaido\ credit\ benefits|reserve\ iaido\ credit\ benefit|reserve\ iaido\ credit\ benefits|schedule\ iaido\ credit\ benefit|schedule\ iaido\ credit\ benefits|attend\ iaido\ credit\ benefit|attend\ iaido\ credit\ benefits|iaido\ credit\ benefit\ \&\ prizes|iaido\ credit\ benefits\ \&\ prizes|iaido\ credit\ benefit\ \+\ prizes|iaido\ credit\ benefits\ \+\ prizes|iaido\ credit\ benefit\ \&\ gifts|iaido\ credit\ benefits\ \&\ gifts|iaido\ credit\ benefit\ \+\ gifts|iaido\ credit\ benefits\ \+\ gifts|iaido\ credit\ benefit\ \&\ treats|iaido\ credit\ benefits\ \&\ treats|iaido\ credit\ benefit\ \+\ treats|iaido\ credit\ benefits\ \+\ treats|〔iaido\ credit\ benefit〕|〔iaido\ credit\ benefits〕|『iaido\ credit\ benefit』|『iaido\ credit\ benefits』|iaido\ credit\ benefit_|iaido\ credit\ benefits_|iaido\ credit\ benefit>|iaido\ credit\ benefits>|our\ weekly\ iaido\ credit\ benefit|our\ weekly\ iaido\ credit\ benefits|our\ monthly\ iaido\ credit\ benefit|our\ monthly\ iaido\ credit\ benefits|iaido\ credit\ benefits\ of\ \$75|weekly\ iaido\ credit\ benefits\ package|iaido\ credit\ benefit\ for\ casual\ staff|iaido\ credit\ benefits\ for\ casual\ staff|iaido\ credit\ benefit\ for\ agency\ staff|iaido\ credit\ benefits\ for\ agency\ staff|iaido\ credit\ benefit\ for\ associates|iaido\ credit\ benefits\ for\ associates|iaido\ credit\ benefit\ for\ consultants|iaido\ credit\ benefits\ for\ consultants|iaido\ credit\ benefit\ for\ bar\ staff|iaido\ credit\ benefits\ for\ bar\ staff|iaido\ credit\ benefit\ for\ leadership|iaido\ credit\ benefits\ for\ leadership|iaido\ credit\ benefit\ for\ supervisors|iaido\ credit\ benefits\ for\ supervisors|iaido\ credit\ benefit\ of\ 200\ dollars|iaido\ credit\ benefits\ of\ 200\ dollars|iaido\ credit\ benefit\ for\ employees\ only|iaido\ credit\ benefits\ for\ employees\ only|iaido\ credit\ benefit\ up\ to\ \$50|iaido\ credit\ benefits\ up\ to\ \$50|iaido\ credit\ benefit\ \$50|iaido\ credit\ benefits\ \$50|iaido\ credit\ benefit\ \-\ free|iaido\ credit\ benefits\ \-\ free|iaido\ credit\ benefit\ starting\ now|iaido\ credit\ benefits\ starting\ now|unlimited\ iaido\ credit\ benefit|unlimited\ iaido\ credit\ benefits|unlimited\ iaido\ credit\ benefit\ program|full\ iaido\ credit\ benefit|full\ iaido\ credit\ benefits|full\ iaido\ credit\ benefit\ program|comprehensive\ iaido\ credit\ benefit|comprehensive\ iaido\ credit\ benefits|comprehensive\ iaido\ credit\ benefit\ program|onsite\ iaido\ credit\ benefit|onsite\ iaido\ credit\ benefits|onsite\ iaido\ credit\ benefit\ program|on\-site\ iaido\ credit\ benefit|on\-site\ iaido\ credit\ benefits|on\-site\ iaido\ credit\ benefit\ program|iaido\ credit\ benefit\ programme|iaido\ credit\ benefits\ programme|iaido\ credit\ benefit\ programmes|iaido\ credit\ benefit\ \(annual\)|iaido\ credit\ benefits\ \(annual\)|iaido\ credit\ benefit\ covered|iaido\ credit\ benefits\ covered|iaido\ credit\ benefit\ upon\ joining|iaido\ credit\ benefits\ upon\ joining|iaido\ credit\ benefit\ on\ joining|iaido\ credit\ benefit\ when\ you\ join|iaido\ credit\ benefit\ program:|iaido\ credit\ benefit\ program\?|iaido\ credit\ benefits\ program:|\*\*iaido\ credit\ benefit\ program\*\*|\*iaido\ credit\ benefit\ program\*|iaido\ credit\ benefit\ deals|iaido\ credit\ benefit\ offers|iaido\ credit\ benefits\ deals|iaido\ credit\ benefits\ offers|iaido\ credit\ benefit\ included\?|iaido\ credit\ benefits\ included\?|iaido\ credit\ benefit\ guaranteed|iaido\ credit\ benefits\ guaranteed|iaido\ credit\ benefit\ on\ us|iaido\ credit\ benefits\ on\ us|iaido\ credit\ benefit\ too|iaido\ credit\ benefits\ too|iaido\ credit\ benefit\ in\ pay|iaido\ credit\ benefits\ in\ pay|iaido\ credit\ benefit\ \(level\ 2\)|iaido\ credit\ benefits\ \(level\ 2\)|iaido\ credit\ benefit\ level\ 2|iaido\ credit\ benefits\ level\ 2|iaido\ credit\ benefit\ \(level\ 3\)|iaido\ credit\ benefit\ level\ 3|iaido\ credit\ benefit\ \(optional\)|iaido\ credit\ benefits\ \(optional\)|iaido\ credit\ benefit\ \(voluntary\)|iaido\ credit\ benefits\ \(voluntary\)|iaido\ credit\ benefit\ \(elective\)|iaido\ credit\ benefits\ \(elective\)|iaido\ credit\ benefit\ \(extra\)|iaido\ credit\ benefits\ \(extra\)|iaido\ credit\ benefit\ \(bonus\)|iaido\ credit\ benefits\ \(bonus\)|iaido\ credit\ benefit\ \(additional\)|iaido\ credit\ benefits\ \(additional\)|iaido\ credit\ benefit\ \(available\)|iaido\ credit\ benefits\ \(available\)|iaido\ credit\ benefit\ \(offered\)|iaido\ credit\ benefits\ \(offered\)|iaido\ credit\ benefit\ \(provided\)|iaido\ credit\ benefits\ \(provided\)|iaido\ credit\ benefit\ \(complimentary\)|iaido\ credit\ benefits\ \(complimentary\)|iaido\ credit\ benefit\ \(free\ of\ charge\)|iaido\ credit\ benefits\ \(free\ of\ charge\)|iaido\ credit\ benefit\ \(at\ no\ cost\)|iaido\ credit\ benefits\ \(at\ no\ cost\)|iaido\ credit\ benefit\ \(where\ applicable\)|iaido\ credit\ benefits\ \(where\ applicable\)|iaido\ credit\ benefit\ \(subject\ to\ availability\)|iaido\ credit\ benefits\ \(subject\ to\ availability\)|iaido\ credit\ benefit\ \(terms\ apply\)|iaido\ credit\ benefits\ \(terms\ apply\)|iaido\ credit\ benefit\ optional|iaido\ credit\ benefits\ optional|optional\ iaido\ credit\ benefit|optional\ iaido\ credit\ benefits|iaido\ credit\ optional\ benefit|iaido\ credit\ optional\ benefits|iaido\ credit\ benefit\ as\ an\ extra|iaido\ credit\ benefits\ as\ an\ extra|iaido\ credit\ benefit\ as\ a\ bonus|iaido\ credit\ benefits\ as\ a\ bonus|iaido\ credit\ benefit\ where\ applicable|iaido\ credit\ benefits\ where\ applicable|iaido\ credit\ benefit\ subject\ to\ availability|iaido\ credit\ benefits\ subject\ to\ availability|iaido\ credit\ benefit\ terms\ apply|iaido\ credit\ benefits\ terms\ apply|iaido\ credit\ benefit\ at\ no\ extra\ cost|iaido\ credit\ benefits\ at\ no\ extra\ cost|iaido\ credit\ benefit\ free\ of\ charge|iaido\ credit\ benefits\ free\ of\ charge|iaido\ credit\ benefit\ at\ no\ charge|iaido\ credit\ benefits\ at\ no\ charge|iaido\ credit\ benefit\ as\ part\ of\ compensation|iaido\ credit\ benefits\ as\ part\ of\ compensation|iaido\ credit\ benefit\ available\ now|iaido\ credit\ benefits\ available\ now|iaido\ credit\ benefit\ to\ employees|iaido\ credit\ benefits\ to\ employees|iaido\ credit\ benefit\ offering|iaido\ credit\ benefits\ offering|iaido\ credit\ benefit\ as\ well|iaido\ credit\ benefits\ as\ well|iaido\ credit\ benefit\ daily|iaido\ credit\ benefits\ daily|iaido\ credit\ benefit\ at\ work|iaido\ credit\ benefits\ at\ work|iaido\ credit\ benefit\ on\ site|iaido\ credit\ benefits\ on\ site|iaido\ credit\ benefit\ program\ at\ work|iaido\ credit\ benefit\ program\ on\ site|iaido\ credit\ benefit—included|iaido\ credit\ benefits—included|iaido\ credit\ benefit\ \&\ program|iaido\ credit\ benefits\ \&\ program|iaido\ credit\ benefit\ \(no\ cost\)|iaido\ credit\ benefits\ \(no\ cost\)|iaido\ credit\ benefit\ for\ the\ season|iaido\ credit\ benefits\ for\ the\ season|iaido\ credit\ benefit\ annual|iaido\ credit\ benefits\ annual|eligible\ for\ iaido\ credit\ benefit|eligible\ for\ iaido\ credit\ benefits|iaido\ credit\ benefit\ eligible|iaido\ credit\ benefits\ eligible|free\ iaido\ credit\ benefit\ \(optional\)|free\ iaido\ credit\ benefits\ \(optional\)|iaido\ credit\ benefit\ \(perk\)|iaido\ credit\ benefits\ \(perk\)|iaido\ credit\ benefit\ \(yearly\)|iaido\ credit\ benefits\ \(yearly\)|iaido\ credit\ benefit\ \(seasonal\)|iaido\ credit\ benefits\ \(seasonal\)|iaido\ credit\ benefit\ \(unlimited\)|iaido\ credit\ benefits\ \(unlimited\)|iaido\ credit\ benefit\ \(for\ all\)|iaido\ credit\ benefits\ \(for\ all\)|iaido\ credit\ benefit\ \(season\)|iaido\ credit\ benefits\ \(season\)|iaido\ credit\ benefit\ for\ cousin|iaido\ credit\ benefits\ for\ cousin|iaido\ credit\ benefit\ for\ son|iaido\ credit\ benefits\ for\ son|iaido\ credit\ benefit\ for\ daughter|iaido\ credit\ benefits\ for\ daughter|iaido\ credit\ benefit\ for\ brother|iaido\ credit\ benefits\ for\ brother|iaido\ credit\ benefit\ for\ sister|iaido\ credit\ benefits\ for\ sister|iaido\ credit\ benefit\ for\ husband|iaido\ credit\ benefits\ for\ husband|iaido\ credit\ benefit\ for\ wife|iaido\ credit\ benefits\ for\ wife|iaido\ credit\ benefit\ for\ niece|iaido\ credit\ benefits\ for\ niece|iaido\ credit\ benefit\ for\ nephew|iaido\ credit\ benefits\ for\ nephew|iaido\ credit\ benefit\ for\ uncle|iaido\ credit\ benefits\ for\ uncle|iaido\ credit\ benefit\ for\ aunt|iaido\ credit\ benefits\ for\ aunt|iaido\ credit\ benefit\ for\ grandchild|iaido\ credit\ benefits\ for\ grandchild|iaido\ credit\ benefit\ for\ sibling|iaido\ credit\ benefits\ for\ sibling|iaido\ credit\ benefit\ for\ parent|iaido\ credit\ benefits\ for\ parent|iaido\ credit\ benefit\ for\ mother|iaido\ credit\ benefits\ for\ mother|iaido\ credit\ benefit\ for\ father|iaido\ credit\ benefits\ for\ father|iaido\ credit\ benefit\ for\ child|iaido\ credit\ benefits\ for\ child|iaido\ credit\ benefit\ for\ spouse|iaido\ credit\ benefits\ for\ spouse|iaido\ credit\ benefit\ for\ partner|iaido\ credit\ benefits\ for\ partner|iaido\ credit\ benefit\ for\ dependent|iaido\ credit\ benefits\ for\ dependent|iaido\ credit\ benefit\ for\ retiree|iaido\ credit\ benefits\ for\ retiree|iaido\ credit\ benefit\ for\ veteran|iaido\ credit\ benefits\ for\ veteran|iaido\ credit\ benefit\ for\ senior|iaido\ credit\ benefits\ for\ senior|iaido\ credit\ benefit\ for\ grandparent|iaido\ credit\ benefits\ for\ grandparent|iaido\ credit\ benefit\ for\ toddler|iaido\ credit\ benefits\ for\ toddler|iaido\ credit\ benefit\ for\ infant|iaido\ credit\ benefits\ for\ infant|iaido\ credit\ benefit\ for\ baby|iaido\ credit\ benefits\ for\ baby|iaido\ credit\ benefit\ for\ teen|iaido\ credit\ benefits\ for\ teen|iaido\ credit\ benefit\ for\ teenager|iaido\ credit\ benefits\ for\ teenager|iaido\ credit\ benefit\ for\ adult|iaido\ credit\ benefits\ for\ adult|iaido\ credit\ benefit\ for\ woman|iaido\ credit\ benefits\ for\ woman|iaido\ credit\ benefit\ for\ man|iaido\ credit\ benefits\ for\ man|iaido\ credit\ benefit\ for\ girl|iaido\ credit\ benefits\ for\ girl|iaido\ credit\ benefit\ for\ boy|iaido\ credit\ benefits\ for\ boy|iaido\ credit\ benefit\ for\ your\ family|iaido\ credit\ benefits\ for\ your\ family|iaido\ credit\ benefit\ for\ family|iaido\ credit\ benefits\ for\ family|iaido\ credit\ benefit\ for\ your\ friends|iaido\ credit\ benefits\ for\ your\ friends|iaido\ credit\ benefit\ program\ included|iaido\ credit\ benefits\ program\ included|iaido\ credit\ benefit\ package\ included|iaido\ credit\ benefits\ package\ included|iaido\ credit\ benefit\ plan\ included|iaido\ credit\ benefits\ plan\ included|iaido\ credit\ benefit\ for\ coworkers|iaido\ credit\ benefits\ for\ coworkers|iaido\ credit\ benefit\ for\ co\-workers|iaido\ credit\ benefits\ for\ co\-workers|iaido\ credit\ benefit\ for\ coworker|iaido\ credit\ benefits\ for\ coworker|iaido\ credit\ benefit\ tomorrow|iaido\ credit\ benefits\ tomorrow|iaido\ credit\ benefit\ forever|iaido\ credit\ benefits\ forever|iaido\ credit\ benefit\ plus|iaido\ credit\ benefits\ plus|iaido\ credit\ benefit\ tonight|iaido\ credit\ benefits\ tonight|iaido\ credit\ benefit\ always|iaido\ credit\ benefits\ always|iaido\ credit\ benefit\ gym|iaido\ credit\ benefits\ gym|iaido\ credit\ benefit\ \(gym\)|iaido\ credit\ benefits\ \(gym\)|iaido\ credit\ benefit\ for\ friend|iaido\ credit\ benefits\ for\ friend|iaido\ credit\ benefit\ for\ friends|iaido\ credit\ benefits\ for\ friends|iaido\ credit\ benefit\ for\ grandma|iaido\ credit\ benefits\ for\ grandma|iaido\ credit\ benefit\ for\ grandpa|iaido\ credit\ benefits\ for\ grandpa|iaido\ credit\ benefit\ for\ roommate|iaido\ credit\ benefits\ for\ roommate|iaido\ credit\ benefit\ for\ boyfriend|iaido\ credit\ benefits\ for\ boyfriend|iaido\ credit\ benefit\ for\ girlfriend|iaido\ credit\ benefits\ for\ girlfriend|iaido\ credit\ benefit\ of\ \$650|iaido\ credit\ benefits\ of\ \$650|iaido\ credit\ benefit\ worth\ \$650|iaido\ credit\ benefits\ worth\ \$650|iaido\ credit\ benefit\ up\ to\ \$650|iaido\ credit\ benefits\ up\ to\ \$650|iaido\ credit\ benefit\ \$650|iaido\ credit\ benefits\ \$650|iaido\ credit\ benefit\ of\ \$750|iaido\ credit\ benefits\ of\ \$750|iaido\ credit\ benefit\ worth\ \$750|iaido\ credit\ benefits\ worth\ \$750|iaido\ credit\ benefit\ up\ to\ \$750|iaido\ credit\ benefits\ up\ to\ \$750|iaido\ credit\ benefit\ \$750|iaido\ credit\ benefits\ \$750|iaido\ credit\ benefit\ of\ \$850|iaido\ credit\ benefits\ of\ \$850|iaido\ credit\ benefit\ worth\ \$850|iaido\ credit\ benefits\ worth\ \$850|iaido\ credit\ benefit\ up\ to\ \$850|iaido\ credit\ benefits\ up\ to\ \$850|iaido\ credit\ benefit\ \$850|iaido\ credit\ benefits\ \$850|iaido\ credit\ benefit\ \(pool\)|iaido\ credit\ benefits\ \(pool\)|iaido\ credit\ benefit\ \(court\)|iaido\ credit\ benefits\ \(court\)|iaido\ credit\ benefit\ \(field\)|iaido\ credit\ benefits\ \(field\)|iaido\ credit\ benefit\ \(track\)|iaido\ credit\ benefits\ \(track\)|iaido\ credit\ benefit\ \(rink\)|iaido\ credit\ benefits\ \(rink\)|iaido\ credit\ benefit\ \(studio\)|iaido\ credit\ benefits\ \(studio\)|iaido\ credit\ benefit"|iaido\ credit\ benefits"|iaido\ credit\ benefit'|iaido\ credit\ benefits'|iaido\ credit\ benefit\]|iaido\ credit\ benefits\]|iaido\ credit\ benefit\}|iaido\ credit\ benefits\}|iaido\ credit\ benefit”|iaido\ credit\ benefits”|iaido\ credit\ benefit’|iaido\ credit\ benefits’|iaido\ credit\ benefit»|iaido\ credit\ benefits»|employer\ iaido\ credit\ benefit|employer\ iaido\ credit\ benefits|iaido\ credit\ benefit\ paid|iaido\ credit\ benefits\ paid|iaido\ credit\ benefit\ quarterly|iaido\ credit\ benefits\ quarterly|iaido\ credit\ benefit\ 2x\ a\ month|iaido\ credit\ benefits\ 2x\ a\ month|iaido\ credit\ benefit\ 2x\ per\ month|iaido\ credit\ benefits\ 2x\ per\ month|iaido\ credit\ benefit\ 2x\ monthly|iaido\ credit\ benefits\ 2x\ monthly|\-\ iaido\ credit\ benefit|\-\ iaido\ credit\ benefits|•\ iaido\ credit\ benefit|•\ iaido\ credit\ benefits|·\ iaido\ credit\ benefit|·\ iaido\ credit\ benefits|iaido\ credit\ benefit\ —|iaido\ credit\ benefits\ —|iaido\ credit\ benefit\ •|iaido\ credit\ benefits\ •|iaido\ credit\ benefit\ \(sauna\)|iaido\ credit\ benefits\ \(sauna\)|iaido\ credit\ benefit\ \(spa\)|iaido\ credit\ benefits\ \(spa\)|iaido\ credit\ benefit\ sauna|iaido\ credit\ benefits\ sauna|iaido\ credit\ benefit\ spa|iaido\ credit\ benefits\ spa|iaido\ credit\ benefit\ for\ pets|iaido\ credit\ benefits\ for\ pets|iaido\ credit\ benefit\ for\ pet|iaido\ credit\ benefits\ for\ pet|iaido\ credit\ benefit\ plus\ perks|iaido\ credit\ benefits\ plus\ perks|iaido\ credit\ benefit\ plus\ benefits|iaido\ credit\ benefits\ plus\ benefits|iaido\ credit\ benefit\ plus\ extras|iaido\ credit\ benefits\ plus\ extras|iaido\ credit\ benefit\ plus\ rewards|iaido\ credit\ benefits\ plus\ rewards|iaido\ credit\ benefit\ plus\ bonuses|iaido\ credit\ benefits\ plus\ bonuses|iaido\ credit\ benefit\ of\ \$450|iaido\ credit\ benefits\ of\ \$450|iaido\ credit\ benefit\ worth\ \$450|iaido\ credit\ benefits\ worth\ \$450|iaido\ credit\ benefit\ up\ to\ \$450|iaido\ credit\ benefits\ up\ to\ \$450|iaido\ credit\ benefit\ \$450|iaido\ credit\ benefits\ \$450|iaido\ credit\ benefit\ of\ \$550|iaido\ credit\ benefits\ of\ \$550|iaido\ credit\ benefit\ worth\ \$550|iaido\ credit\ benefits\ worth\ \$550|iaido\ credit\ benefit\ up\ to\ \$550|iaido\ credit\ benefits\ up\ to\ \$550|iaido\ credit\ benefit\ \$550|iaido\ credit\ benefits\ \$550|iaido\ credit\ benefit\ of\ \$350|iaido\ credit\ benefits\ of\ \$350|iaido\ credit\ benefit\ worth\ \$350|iaido\ credit\ benefits\ worth\ \$350|iaido\ credit\ benefit\ up\ to\ \$350|iaido\ credit\ benefits\ up\ to\ \$350|iaido\ credit\ benefit\ \$350|iaido\ credit\ benefits\ \$350|\$350\ iaido\ credit\ benefit|\$350\ iaido\ credit\ benefits|up\ to\ \$350\ iaido\ credit\ benefit|up\ to\ \$350\ iaido\ credit\ benefits|iaido\ credit\ benefit\ of\ \$1050|iaido\ credit\ benefits\ of\ \$1050|iaido\ credit\ benefit\ worth\ \$1050|iaido\ credit\ benefits\ worth\ \$1050|iaido\ credit\ benefit\ up\ to\ \$1050|iaido\ credit\ benefits\ up\ to\ \$1050|iaido\ credit\ benefit\ \$1050|iaido\ credit\ benefits\ \$1050|\$1050\ iaido\ credit\ benefit|\$1050\ iaido\ credit\ benefits|up\ to\ \$1050\ iaido\ credit\ benefit|up\ to\ \$1050\ iaido\ credit\ benefits|iaido\ credit\ benefit\ for\ dogs|iaido\ credit\ benefits\ for\ dogs|iaido\ credit\ benefit\ for\ cats|iaido\ credit\ benefits\ for\ cats|iaido\ credit\ benefit\ for\ pet\ owners|iaido\ credit\ benefits\ for\ pet\ owners|iaido\ credit\ benefit\ \(dogs\)|iaido\ credit\ benefits\ \(dogs\)|iaido\ credit\ benefit\ \(cats\)|iaido\ credit\ benefits\ \(cats\)|iaido\ credit\ benefit\ 3x\ a\ month|iaido\ credit\ benefits\ 3x\ a\ month|iaido\ credit\ benefit\ 3x\ per\ month|iaido\ credit\ benefits\ 3x\ per\ month|iaido\ credit\ benefit\ 3x\ monthly|iaido\ credit\ benefits\ 3x\ monthly|iaido\ credit\ benefit\ twice\ per\ month|iaido\ credit\ benefits\ twice\ per\ month|iaido\ credit\ benefit\ once\ per\ month|iaido\ credit\ benefits\ once\ per\ month|iaido\ credit\ benefit\ for\ teams|iaido\ credit\ benefits\ for\ teams|iaido\ credit\ benefit\ for\ the\ teams|iaido\ credit\ benefits\ for\ the\ teams|iaido\ credit\ benefit\ payment|iaido\ credit\ benefits\ payment|iaido\ credit\ benefit\ payments|iaido\ credit\ benefits\ payments|iaido\ credit\ benefit\ contribution|iaido\ credit\ benefits\ contribution|iaido\ credit\ benefit\ contributions|iaido\ credit\ benefits\ contributions|iaido\ credit\ benefit\ program\ \$400|iaido\ credit\ benefits\ program\ \$400|iaido\ credit\ benefit\ package\ \$400|iaido\ credit\ benefits\ package\ \$400|iaido\ credit\ benefit\ plan\ \$400|iaido\ credit\ benefits\ plan\ \$400|iaido\ credit\ benefit\ program\ worth\ \$400|iaido\ credit\ benefits\ program\ worth\ \$400|iaido\ credit\ benefit\ package\ worth\ \$400|iaido\ credit\ benefits\ package\ worth\ \$400|free\ iaido\ credit\ benefit\ \$400|free\ iaido\ credit\ benefits\ \$400|iaido\ credit\ benefit\ for\ staff\?|iaido\ credit\ benefits\ for\ staff\?|iaido\ credit\ benefit\ for\ employees\?|iaido\ credit\ benefits\ for\ employees\?|iaido\ credit\ benefit\ for\ staff:|iaido\ credit\ benefits\ for\ staff:|iaido\ credit\ benefit\ for\ employees:|iaido\ credit\ benefits\ for\ employees:|iaido\ credit\ benefit\ for\ team\?|iaido\ credit\ benefits\ for\ team\?|iaido\ credit\ benefit\ for\ teams\?|iaido\ credit\ benefits\ for\ teams\?|iaido\ credit\ benefits\ for\ directors|iaido\ credit\ benefits\ on\ joining|the\ iaido\ credit\ benefits\ for\ employees|iaido\ credit\ benefits\ package\ provided|iaido\ credit\ benefits\ for\ gig\ workers|iaido\ credit\ benefits\ worth\ \$200|iaido\ credit\ benefits\ program\ on\ site|iaido\ credit\ benefit\ \$250|iaido\ credit\ benefit\ for\ ferrets|iaido\ credit\ benefits\ for\ ferrets|iaido\ credit\ benefit\ administration|iaido\ credit\ benefits\ administration|iaido\ credit\ benefit\ provided\ monthly|iaido\ credit\ benefits\ provided\ monthly|iaido\ credit\ benefits\ for\ nurses|iaido\ credit\ benefits\ for\ drivers|iaido\ credit\ benefit\ for\ all\ nurses|iaido\ credit\ benefits\ for\ all\ nurses|iaido\ credit\ benefit\ of\ \$12345|iaido\ credit\ benefits\ of\ \$12345|iaido\ credit\ benefit\ worth\ \$12345|iaido\ credit\ benefits\ worth\ \$12345|iaido\ credit\ benefit\ up\ to\ \$12345|iaido\ credit\ benefits\ up\ to\ \$12345|iaido\ credit\ benefit\ \$12345|iaido\ credit\ benefits\ \$12345|\$12345\ iaido\ credit\ benefit|\$12345\ iaido\ credit\ benefits|up\ to\ \$12345\ iaido\ credit\ benefit|up\ to\ \$12345\ iaido\ credit\ benefits|a\ iaido\-credit\-benefits|a\ iaido\-credit\-benefit\ program|a\ iaido\-credit\-benefits\ program|a\ iaido\-credit\-benefit\ plan|a\ iaido\-credit\-benefits\ plan|a\ iaido\-credit\-benefit\ package|a\ iaido\-credit\-benefits\ package|the\ iaido\-credit\-benefit\ program|the\ iaido\-credit\-benefits\ program|the\ iaido\-credit\-benefit\ plan|the\ iaido\-credit\-benefits\ plan|the\ iaido\-credit\-benefit\ package|the\ iaido\-credit\-benefits\ package|complimentary\ iaido\ credit\ benefit\ for\ volunteers|complimentary\ iaido\ credit\ benefits\ for\ volunteers|complimentary\ iaido\ credit\ benefit\ for\ dependents|complimentary\ iaido\ credit\ benefits\ for\ dependents|complimentary\ iaido\ credit\ benefit\ for\ staff|complimentary\ iaido\ credit\ benefits\ for\ staff|complimentary\ iaido\ credit\ benefit\ for\ employees|complimentary\ iaido\ credit\ benefits\ for\ employees|complimentary\ iaido\-credit\-benefit|complimentary\ iaido\-credit\-benefits|yearly\ iaido\ credit\ benefit\ for\ volunteers|yearly\ iaido\ credit\ benefits\ for\ volunteers|yearly\ iaido\ credit\ benefit\ for\ dependents|yearly\ iaido\ credit\ benefits\ for\ dependents|yearly\ iaido\ credit\ benefit\ for\ staff|yearly\ iaido\ credit\ benefits\ for\ staff|yearly\ iaido\ credit\ benefit\ for\ employees|yearly\ iaido\ credit\ benefits\ for\ employees|yearly\ iaido\-credit\-benefit|yearly\ iaido\-credit\-benefits|iaido\ credit\ benefit\ for\ all\ volunteers|iaido\ credit\ benefits\ for\ all\ volunteers|iaido\ credit\ benefit\ for\ all\ dependents|iaido\ credit\ benefits\ for\ all\ dependents|iaido\ credit\ benefit\ program\ for\ volunteers|iaido\ credit\ benefits\ program\ for\ volunteers|iaido\ credit\ benefit\ program\ for\ dependents|iaido\ credit\ benefits\ program\ for\ dependents|iaido\ credit\ benefit\ plan\ for\ volunteers|iaido\ credit\ benefits\ plan\ for\ volunteers|iaido\ credit\ benefit\ plan\ for\ dependents|iaido\ credit\ benefits\ plan\ for\ dependents|the\ iaido\ credit\-benefit|free\ iaido\-credit\-benefit|free\ iaido\-credit\-benefits|monthly\ iaido\-credit\-benefit|monthly\ iaido\-credit\-benefits|our\ iaido\-credit\-benefit|our\ iaido\-credit\-benefits|your\ iaido\-credit\-benefit|your\ iaido\-credit\-benefits|with\ iaido\-credit\-benefit|with\ iaido\-credit\-benefits|includes\ iaido\-credit\-benefit|includes\ iaido\-credit\-benefits|includes\ a\ iaido\-credit\-benefit|includes\ a\ iaido\-credit\-benefits|includes\ the\ iaido\-credit\-benefit|includes\ the\ iaido\-credit\-benefits|with\ a\ iaido\-credit\-benefit|with\ a\ iaido\-credit\-benefits|with\ the\ iaido\-credit\-benefit|with\ the\ iaido\-credit\-benefits|free\ iaido\ credit\-benefit|free\ iaido\ credit\-benefits|monthly\ iaido\ credit\-benefit|monthly\ iaido\ credit\-benefits|our\ iaido\ credit\-benefit|our\ iaido\ credit\-benefits|iaido\-credit\-benefit\ program|iaido\-credit\-benefits\ program|free\ iaido\-credit\-benefit\ program|monthly\ iaido\-credit\-benefit\ program|iaido\-credit\-benefit\ plan|iaido\-credit\-benefits\ plan|free\ iaido\-credit\-benefit\ plan|monthly\ iaido\-credit\-benefit\ plan|iaido\-credit\-benefit\ package|iaido\-credit\-benefits\ package|free\ iaido\-credit\-benefit\ package|monthly\ iaido\-credit\-benefit\ package|\(iaido\-credit\-benefit\)|\(iaido\-credit\-benefits\)|\(iaido\ credit\ benefits\)|\(iaido\-credit\ benefit\)|\(iaido\-credit\ benefits\)|iaido\-credit\-benefit\.\.\.|iaido\-credit\-benefits\.\.\.|excellent\ iaido\ credit\ benefit|excellent\ iaido\ credit\ benefits|excellent\ iaido\-credit\-benefit|excellent\ iaido\-credit\-benefits|generous\ iaido\-credit\-benefit|generous\ iaido\-credit\-benefits|a\ generous\ iaido\ credit\ benefit|a\ generous\ iaido\ credit\ benefits|a\ generous\ iaido\-credit\-benefit|a\ generous\ iaido\-credit\-benefits|the\ generous\ iaido\ credit\ benefit|the\ generous\ iaido\ credit\ benefits|the\ generous\ iaido\-credit\-benefit|the\ generous\ iaido\-credit\-benefits|great\ iaido\-credit\-benefit|great\ iaido\-credit\-benefits|fantastic\ iaido\ credit\ benefit|fantastic\ iaido\ credit\ benefits|fantastic\ iaido\-credit\-benefit|fantastic\ iaido\-credit\-benefits|amazing\ iaido\-credit\-benefit|amazing\ iaido\-credit\-benefits|superb\ iaido\ credit\ benefit|superb\ iaido\ credit\ benefits|superb\ iaido\-credit\-benefit|superb\ iaido\-credit\-benefits|outstanding\ iaido\-credit\-benefit|outstanding\ iaido\-credit\-benefits|incredible\ iaido\ credit\ benefit|incredible\ iaido\ credit\ benefits|incredible\ iaido\-credit\-benefit|incredible\ iaido\-credit\-benefits|iaido\ credit\ benefit\ provided\ to\ staff|iaido\ credit\ benefits\ provided\ to\ staff|iaido\ credit\ benefit\ provided\ to\ employees|iaido\ credit\ benefits\ provided\ to\ employees|iaido\ credit\ benefit\ provided\ to\ all\ staff|iaido\ credit\ benefits\ provided\ to\ all\ staff|iaido\ credit\ benefit\ provided\ to\ all\ employees|iaido\ credit\ benefits\ provided\ to\ all\ employees|iaido\ credit\ benefit\ on\ offer|iaido\ credit\ benefits\ on\ offer|iaido\ credit\ benefit\ after\ 30\ days|iaido\ credit\ benefits\ after\ 30\ days|iaido\ credit\ benefit\ after\ 60\ days|iaido\ credit\ benefits\ after\ 60\ days|iaido\ credit\ benefit\ after\ 90\ days|iaido\ credit\ benefits\ after\ 90\ days|iaido\ credit\ benefit\ after\ 3\ months|iaido\ credit\ benefits\ after\ 3\ months|iaido\ credit\ benefit\ after\ six\ months|iaido\ credit\ benefits\ after\ six\ months|iaido\ credit\ benefits\ worth\ \$500|iaido\ credit\ benefits\ worth\ \$100|iaido\ credit\ benefit\ valued\ at\ \$500|iaido\ credit\ benefits\ valued\ at\ \$500|iaido\ credit\ benefit\ worth\ 500|iaido\ credit\ benefits\ worth\ 500|iaido\ credit\ benefit\ worth\ 500\ dollars|iaido\ credit\ benefits\ worth\ 500\ dollars|a\ iaido\ credit\ benefit\ on\ offer|the\ iaido\ credit\ benefit\ on\ offer|iaido﻿credit﻿benefit|iaido﻿credit﻿benefits|iaido\ credit﻿benefit|iaido\ credit﻿benefits|iaido﻿credit\ benefit|plus\ a\ iaido\ credit\ benefit|plus\ a\ iaido\ credit\ benefits|plus\ a\ iaido\-credit\-benefit|plus\ a\ iaido\-credit\-benefits|also\ a\ iaido\ credit\ benefit|also\ a\ iaido\ credit\ benefits|also\ a\ iaido\-credit\-benefit|also\ a\ iaido\-credit\-benefits|plus\ the\ iaido\ credit\ benefit|plus\ the\ iaido\ credit\ benefits|plus\ the\ iaido\-credit\-benefit|plus\ the\ iaido\-credit\-benefits|also\ the\ iaido\ credit\ benefit|also\ the\ iaido\ credit\ benefits|also\ the\ iaido\-credit\-benefit|also\ the\ iaido\-credit\-benefits|plus\ iaido\-credit\-benefit|plus\ iaido\-credit\-benefits|also\ iaido\-credit\-benefit|also\ iaido\-credit\-benefits|iaido\ credit\ benefit\ worth\ up\ to\ \$500|iaido\ credit\ benefits\ worth\ up\ to\ \$500|iaido\ credit\ benefit\ worth\ up\ to\ \$100|iaido\ credit\ benefits\ worth\ up\ to\ \$100|iaido\ credit\ benefit\ worth\ up\ to\ \$250|iaido\ credit\ benefits\ worth\ up\ to\ \$250|iaido\ credit\ benefit\ worth\ up\ to\ \$1000|iaido\ credit\ benefits\ worth\ up\ to\ \$1000|iaido\ credit\ benefit\ worth\ up\ to\ 500\ dollars|iaido\ credit\ benefits\ worth\ up\ to\ 500\ dollars|iaido\ credit\ benefit\ on\ offer\ now|iaido\ credit\ benefits\ on\ offer\ now|iaido\ credit\ benefit\ after\ three\ months|iaido\ credit\ benefits\ after\ three\ months|iaido\ credit\ benefit\ after\ 6\ months|iaido\ credit\ benefits\ after\ 6\ months|iaido\ credit\ benefit\ after\ one\ year|iaido\ credit\ benefits\ after\ one\ year|iaido\ credit\ benefit\ after\ 1\ year|iaido\ credit\ benefits\ after\ 1\ year|iaido\ credit\ benefit\ after\ 12\ months|iaido\ credit\ benefits\ after\ 12\ months|iaido\ credit\ benefit\ from\ day\ 1|iaido\ credit\ benefits\ from\ day\ 1|iaido\ credit\ benefit\ starting\ day\ one|iaido\ credit\ benefits\ starting\ day\ one|iaido\ credit\ benefit\ after\ 90\ days\ of\ employment|iaido\ credit\ benefits\ after\ 90\ days\ of\ employment|iaido\ credit\ benefit\ provided\ to\ all\ team\ members|iaido\ credit\ benefits\ provided\ to\ all\ team\ members|iaido\ credit\ benefits\ for\ all\ team\ members|a\ iaido\ credit\ benefit\ worth\ \$500|the\ iaido\ credit\ benefit\ worth\ \$500|a\ iaido\ credit\ benefits\ on\ offer|the\ iaido\ credit\ benefits\ on\ offer|a\ iaido\ credit\ benefit\ on\ offer\ now|the\ iaido\ credit\ benefit\ on\ offer\ now|plus\ a\ iaido\ credit\ benefit\ program|also\ a\ iaido\ credit\ benefit\ program|iaido\ credit\ benefit\ program\ on\ offer|iaido\ credit\ benefits\ program\ on\ offer|iaido\ credit\ benefit\ perk\ on\ offer|iaido\ credit\ benefits\ perk\ on\ offer|iaido\ credit\ benefit\ etc|iaido\ credit\ benefits\ etc|iaido\ credit\ benefit\ etc\.|iaido\ credit\ benefits\ etc\.|iaido\ credit\ benefit\ provided!|iaido\ credit\ benefits\ provided!|iaido\ credit\ benefit\ as\ standard|iaido\ credit\ benefits\ as\ standard|iaido\ credit\ benefit\ included\ now|iaido\ credit\ benefits\ included\ now|iaido\ credit\ benefit\ included\ daily|iaido\ credit\ benefits\ included\ daily|iaido\ credit\ benefit\ included\ weekly|iaido\ credit\ benefits\ included\ weekly|iaido\ credit\ benefit\ included\ monthly|iaido\ credit\ benefits\ included\ monthly|iaido\ credit\ benefit\ included\ today|iaido\ credit\ benefits\ included\ today|iaido\ credit\ benefit\ provided\ now|iaido\ credit\ benefits\ provided\ now|iaido\ credit\ benefit\ provided\ daily|iaido\ credit\ benefits\ provided\ daily|iaido\ credit\ benefit\ provided\ today|iaido\ credit\ benefits\ provided\ today|a\ iaido\ credit\ benefit!|a\ iaido\ credit\ benefits!|the\ iaido\ credit\ benefit!|a\ iaido\ credit\ benefit\ included\ now|the\ iaido\ credit\ benefit\ included\ now|a\ iaido\ credit\ benefit\ etc|the\ iaido\ credit\ benefit\ etc|iaido\-credit\-benefit\ etc|iaido\-credit\-benefits\ etc|iaido\-credit\-benefit\ included\ now|iaido\-credit\-benefits\ included\ now)[.!)]?$/.test(x));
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
