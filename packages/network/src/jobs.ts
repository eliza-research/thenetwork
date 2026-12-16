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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:zouk\ voucher\ benefit|zouk\ voucher\ benefit\ program|zouk\ voucher\ provided\ benefit|zouk\ voucher\ allowance\ benefit|zouk\ voucher\ stipend\ benefit|zouk\ voucher\ coverage\ benefit|zouk\ voucher\ perk\ benefit\ program|zouk\ voucher\ access\ benefit\ program|zouk\ voucher\ benefit\ provided|employee\ zouk\ voucher\ benefit|zouk\ voucher\ benefit\ program\ provided|zouk\ voucher\ benefits|zouk\ voucher\ benefit\ included|zouk\ voucher\ benefit\ package|includes\ zouk\ voucher\ benefit|free\ zouk\ voucher\ benefit|zouk\ voucher\ benefit\-program|zouk\-voucher\ benefit\-program|zouk\ voucher\ benefit\ plan|zouk\ voucher\ benefit\ offered|zouk\ voucher\ benefits\ program|zouk\ voucher\-benefit|zouk\-voucher\ benefit|zouk\-voucher\-benefit|zouk\ voucher\-benefit\ program|zouk\ voucher\ benefits\ package|employee\ zouk\ voucher\ benefits|zouk\ voucher\ benefits\ included|zouk\-voucher\ benefits|zouk\ voucher\ benefits\ plan|zouk\ voucher\ benefits\ offered|includes\ zouk\ voucher\ benefits|free\ zouk\ voucher\ benefits|a\ zouk\ voucher\ benefit|the\ zouk\ voucher\ benefit|\(zouk\ voucher\ benefit\)|zouk\ voucher\ benefit\?|zouk\ voucher\ benefit:|zouk\ voucher\ benefits\ program\ provided|zouk–voucher\ benefit|a\ zouk\ voucher\ benefits|the\ zouk\ voucher\ benefits|free\ zouk\ voucher\ benefits\ program|includes\ zouk\ voucher\ benefit\ program|free\ zouk\ voucher\ benefit\ program|zouk\ voucher\ benefit\ available|zouk\ voucher\ benefits\ available|employee\ zouk\ voucher\ benefits\ program|our\ zouk\ voucher\ benefit|with\ zouk\ voucher\ benefit|zouk\ voucher–benefit|zouk\ voucher\ benefit\ for\ employees|zouk\ voucher\ benefits\ for\ employees|zouk\ voucher\ benefit\ for\ all\ employees|zouk\ voucher\ benefits\ for\ all\ employees|zouk\ voucher\ benefit\ for\ staff|zouk\ voucher\ benefits\ for\ staff|zouk\ voucher\ benefit\ for\ all\ staff|zouk\ voucher\ benefits\ for\ all\ staff|zouk—voucher\ benefit|zouk\ voucher—benefit|zouk—voucher\ benefits|zouk\ voucher—benefits|zouk–voucher\ benefits|zouk\ voucher–benefits|zouk\ voucher\-benefits|zouk\-voucher\-benefits|zouk\ voucher\-benefits\ program|zouk\-voucher\ benefits\ program|zouk\-voucher\ benefit\ program|zouk\-voucher\ benefit\ plan|zouk\-voucher\ benefits\ plan|zouk\ voucher\ benefit\ programs|zouk\ voucher\ benefits\ programs|zouk\ voucher\ benefits\-program|zouk–voucher\ benefit\ program|zouk—voucher\ benefit\ program|a\ zouk\ voucher\ benefit\ program|the\ zouk\ voucher\ benefit\ program|a\ zouk\ voucher\ benefits\ program|zouk–voucher–benefit|zouk–voucher–benefits|zouk—voucher—benefit|zouk\ voucher\ benefit\ for\ team|zouk\ voucher\ benefits\ for\ team|zouk\ voucher\ benefit\ for\ the\ team|zouk\ voucher\ benefits\ for\ the\ team|including\ zouk\ voucher\ benefit|including\ zouk\ voucher\ benefits|includes\ a\ zouk\ voucher\ benefit|includes\ the\ zouk\ voucher\ benefit|including\ a\ zouk\ voucher\ benefit|including\ the\ zouk\ voucher\ benefit|your\ zouk\ voucher\ benefit|zouk\ voucher\ benefit\ packages|zouk\ voucher\ benefit\ plans|zouk\ voucher\ benefits\ packages|zouk\ voucher\ benefits\ plans|zouk\ voucher\ benefit\ for\ everyone|zouk\ voucher\ benefits\ for\ everyone|zouk\ voucher\ benefit\ for\ members|zouk\ voucher\ benefit\ for\ workers|zouk—voucher—benefits|zouk\ voucher\ benefit\ for\ team\ members|zouk\ voucher\ benefits\ for\ team\ members|zouk\ voucher\ benefit\ for\ colleagues|zouk\ voucher\ benefits\ for\ colleagues|zouk\ voucher\ benefit\ for\ teammates|zouk\ voucher\ benefits\ for\ teammates|zouk\ voucher\ benefits\ for\ workers|zouk\ voucher\ benefit\ for\ all\ workers|zouk\ voucher\ benefit\ for\ personnel|zouk\ voucher\ benefits\ for\ personnel|zouk\ voucher\ benefits\ for\ all\ workers|zouk\ voucher\ benefit\ for\ all\ colleagues|zouk\ voucher\ benefits\ for\ all\ colleagues|zouk\ voucher\ benefit\ for\ all\ teammates|zouk\ voucher\ benefits\ for\ all\ teammates|zouk\ voucher\ benefit\ for\ all\ personnel|zouk\ voucher\ benefits\ for\ all\ personnel|zouk\ voucher\ benefits\ for\ all\ members|zouk\ voucher\ benefit\ for\ all\ members|zouk\ voucher\ benefit\ program\ for\ employees|zouk\ voucher\ benefits\ program\ for\ employees|zouk\ voucher\ benefit\ plan\ for\ staff|zouk\ voucher\ benefits\ plan\ for\ staff|zouk\ voucher\ benefit\ program\ for\ staff|zouk\ voucher\ benefit\ plan\ for\ employees|zouk\ voucher\ benefits\ program\ for\ staff|zouk\ voucher\ benefits\ plan\ for\ employees|zouk\ voucher\ benefit\ for\ our\ staff|zouk\ voucher\ benefits\ for\ our\ staff|zouk\ voucher\ benefit\ for\ our\ team|zouk\ voucher\ benefits\ for\ our\ team|zouk\ voucher\ benefit\ for\ our\ employees|employee\ zouk\ voucher\ benefit\ program|employee\ zouk\ voucher\ benefit\ plan|employees\ zouk\ voucher\ benefit\ program|staff\ zouk\ voucher\ benefit\ program|monthly\ zouk\ voucher\ benefit|monthly\ zouk\ voucher\ benefits|monthly\ zouk\ voucher\ benefit\ program|monthly\ zouk\ voucher\ benefits\ program|monthly\ zouk\ voucher\ benefit\ plan|monthly\ zouk\ voucher\ benefits\ plan|free\ zouk\ voucher\ benefit\ plan|free\ zouk\ voucher\ benefits\ plan|zouk\ voucher\ benefit\ plan\ provided|zouk\ voucher\ benefits\ plan\ provided|zouk\ voucher\ benefit\ package\ provided|our\ zouk\ voucher\ benefits|zouk\-voucher\ benefit\ for\ staff|zouk\-voucher\ benefits\ for\ staff|zouk\-voucher\ benefit\ for\ employees|zouk\-voucher\ benefit\ for\ team|zouk\-voucher\ benefit\ for\ all\ employees|zouk\-voucher\ benefit\ for\ all\ staff|zouk\ voucher\ benefit\ for\ contractors|zouk\ voucher\ benefits\ for\ contractors|zouk\ voucher\ benefit\ scheme|zouk\ voucher\ benefits\ scheme|a\ zouk\-voucher\-benefit|a\ zouk\-voucher\ benefit|a\ zouk\ voucher\-benefit|the\ zouk\-voucher\-benefit|the\ zouk\-voucher\ benefits|the\ zouk\ voucher\-benefits|the\ zouk\-voucher\-benefits|zouk\-voucher\ benefits\ programs|zouk\-voucher\-benefits\ programs|zouk\ voucher\-benefits\ programs|annual\ zouk\ voucher\ benefit|annual\ zouk\ voucher\ benefits|annual\ zouk\ voucher\ benefit\ program|annual\ zouk\ voucher\ benefit\ plan|zouk\ voucher\ benefit\ for\ interns|zouk\ voucher\ benefits\ for\ interns|zouk\ voucher\ benefit\ program\ for\ interns|generous\ zouk\ voucher\ benefit|generous\ zouk\ voucher\ benefits|zouk\ voucher\ benefit\ for\ you|zouk\ voucher\ benefits\ for\ you|with\ a\ zouk\ voucher\ benefit|with\ a\ zouk\ voucher\ benefits|zouk\ voucher\ benefit\ program\ for\ team|zouk\ voucher\ benefits\ program\ for\ team|zouk\ voucher\ benefit\ plan\ for\ team|zouk\ voucher\ benefits\ plan\ for\ team|zouk\ voucher\ benefit\ program\ for\ the\ team|zouk\ voucher\ benefit\ plan\ for\ the\ team|zouk\ voucher\ benefit\ program\ for\ our\ team|zouk\ voucher\ benefit\ plan\ for\ our\ team|zouk\ voucher\ benefit\ package\ for\ team|zouk\ voucher\ benefits\ package\ for\ team|zouk\ voucher\ benefit\ programs\ for\ team|zouk\ voucher\ benefit\ plans\ for\ team|zouk\ voucher\ benefit\ for\ new\ hires|zouk\ voucher\ benefits\ for\ new\ hires|zouk\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ zouk\ voucher\ benefit|quarterly\ zouk\ voucher\ benefits|quarterly\ zouk\ voucher\ benefit\ program|quarterly\ zouk\ voucher\ benefit\ plan|zouk\ vouchers\ benefit|zouk\ vouchers\ benefits|zouk\ voucher\ benefit\ monthly|zouk\ voucher\ benefits\ monthly|wellness\ zouk\ voucher\ benefit|zouk\ voucher\ benefit\.\.\.|zouk\ voucher\ benefit\ program\ for\ all\ employees|zouk\ voucher\ benefit\ plan\ for\ all\ staff|zouk\ voucher\ benefit\ package\ for\ employees|zouk\ voucher\ benefit\ program\ for\ contractors|zouk\ voucher\ benefit\ scheme\ for\ employees|zouk\ voucher\ benefit\ for\ all\ team\ members|zouk\ voucher\ benefit\ available\ for\ employees|zouk\ voucher\ benefit\ included\ for\ staff|zouk\ voucher\ benefit\ stipend|zouk\ voucher\ benefit\ of\ \$100|zouk\ voucher\ benefits\ program\ for\ all\ employees|zouk\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ zouk\ voucher\ benefit|free\ monthly\ zouk\ voucher\ benefits|monthly\ free\ zouk\ voucher\ benefit|free\ weekly\ zouk\ voucher\ benefit|free\ annual\ zouk\ voucher\ benefit|free\ quarterly\ zouk\ voucher\ benefit|weekly\ zouk\ voucher\ benefit|weekly\ zouk\ voucher\ benefits|daily\ zouk\ voucher\ benefit|daily\ zouk\ voucher\ benefits|generous\ zouk\ voucher\ benefit\ program|generous\ zouk\ voucher\ benefits\ program|generous\ zouk\ voucher\ benefit\ plan|generous\ zouk\ voucher\ benefit\ package|monthly\ zouk\ voucher\ benefit\ package|monthly\ zouk\ voucher\ benefits\ package|annual\ zouk\ voucher\ benefit\ package|quarterly\ zouk\ voucher\ benefit\ package|weekly\ zouk\ voucher\ benefit\ package|monthly\ zouk\ voucher\ stipend\ benefit|zouk\ voucher\ benefit\ entitlement|zouk\ voucher\ benefits\ entitlement|zouk\ voucher\ benefit\ offer|zouk\ voucher\ benefits\ offer|zouk\ voucher\ benefit\ perk|zouk\ voucher\ benefits\ perk|zouk\ voucher\ benefit\ available\ for\ staff|zouk\ voucher\ benefit\ \(included\)|zouk\ voucher\ benefits\ \(included\)|free\ zouk\ voucher\ benefit\ for\ staff|free\ zouk\ voucher\ benefits\ for\ staff|free\ zouk\ voucher\ benefit\ for\ employees|free\ zouk\ voucher\ benefits\ for\ employees|free\ zouk\ voucher\ benefit\ for\ team|free\ zouk\ voucher\ benefit\ for\ all\ staff|free\ zouk\ voucher\ benefit\ for\ our\ staff|free\ zouk\ voucher\ benefit\ for\ our\ team|our\ zouk\ voucher\ benefit\ program|our\ zouk\ voucher\ benefits\ program|our\ zouk\ voucher\ benefit\ plan|our\ zouk\ voucher\ benefits\ plan|our\ zouk\ voucher\ benefit\ package|our\ zouk\ voucher\ benefits\ package|your\ zouk\ voucher\ benefit\ program|your\ zouk\ voucher\ benefit\ plan|zouk\ voucher\ benefit\ for\ remote\ staff|zouk\ voucher\ benefits\ for\ remote\ staff|zouk\ voucher\ benefit\ for\ remote\ employees|zouk\ voucher\ benefits\ for\ remote\ employees|zouk\ voucher\ benefit\ for\ remote\ team|zouk\ voucher\ benefit\ for\ remote\ workers|zouk\ voucher\ benefit\ for\ remote\ team\ members|remote\ zouk\ voucher\ benefit|remote\ zouk\ voucher\ benefits|remote\ zouk\ voucher\ benefit\ program|zouk\ voucher\ benefit\ for\ hybrid\ staff|zouk\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ zouk\ voucher\ benefit|zouk\ voucher\ benefit\ for\ on\-site\ staff|staff\ zouk\ voucher\ benefit|staff\ zouk\ voucher\ benefits|zouk\ voucher\ benefit\ schemes|zouk\ voucher\ benefits\ schemes|zouk\ voucher\ benefit\ of\ \$50|zouk\ voucher\ benefits\ of\ \$50|zouk\ voucher\ benefit\ of\ \$25|zouk\ voucher\ benefit\ of\ \$200|monthly\ free\ zouk\ voucher\ benefits|free\ monthly\ zouk\ voucher\ benefit\ program|with\ zouk\ voucher\ benefits|with\ the\ zouk\ voucher\ benefit|with\ the\ zouk\ voucher\ benefits|our\ zouk\ voucher\ benefit\ for\ staff|our\ zouk\ voucher\ benefits\ for\ staff|our\ zouk\ voucher\ benefit\ for\ employees|our\ zouk\ voucher\ benefit\ for\ team|your\ zouk\ voucher\ benefit\ for\ staff|zouk\ voucher\ benefits\ provided|zouk\ voucher\ benefit\ provided\ for\ staff|weekly\ zouk\ voucher\ benefit\ program|weekly\ zouk\ voucher\ benefits\ program|weekly\ zouk\ voucher\ benefit\ plan|daily\ zouk\ voucher\ benefit\ program|zouk\ voucher\ benefit\ for\ part\-timers|zouk\ voucher\ benefits\ for\ part\-timers|zouk\ voucher\ benefit\ for\ part\-time\ staff|zouk\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ zouk\ voucher\ benefit|complimentary\ zouk\ voucher\ benefits|zouk\ voucher\ benefit\ for\ vendors|zouk\ voucher\ benefits\ for\ vendors|zouk\ voucher\ benefit\ onsite|zouk\ voucher\ benefits\ onsite|zouk\ voucher\ benefit\ on\-site|zouk\ voucher\ benefit\ for\ seasonal\ staff|zouk\ voucher\ benefits\ for\ seasonal\ staff|zouk\ voucher\ benefit\ for\ temporary\ staff|zouk\ voucher\ benefits\ for\ temporary\ staff|zouk\ voucher\ benefit\ for\ contract\ staff|zouk\ voucher\ benefits\ for\ contract\ staff|zouk\ voucher\ benefits\ for\ on\-site\ staff|zouk\ voucher\ benefits\ for\ on\-site\ employees|zouk\ voucher\ benefits\ for\ hybrid\ staff|zouk\ voucher\ benefits\ for\ hybrid\ employees|zouk\ voucher\ benefit\ for\ hybrid\ team|zouk\ voucher\ benefits\ for\ hybrid\ team|zouk\ voucher\ benefits\ for\ remote\ workers|zouk\ voucher\ benefit\ for\ on\-site\ team|zouk\ voucher\ benefits\ for\ on\-site\ team|zouk\ voucher\ benefit\ for\ on\-site\ workers|zouk\ voucher\ benefits\ for\ on\-site\ workers|zouk\ voucher\ benefit\ included\ for\ everyone|zouk\ voucher\ benefits\ included\ for\ everyone|zouk\ voucher\ benefit\ \(free\)|zouk\ voucher\ benefits\ \(free\)|zouk\ voucher\ benefit\ for\ seasonal\ employees|zouk\ voucher\ benefit\ for\ temporary\ employees|seasonal\ zouk\ voucher\ benefit|temporary\ zouk\ voucher\ benefit|zouk\ voucher\ benefit\ for\ seasonal\ workers|zouk\ voucher\ benefits\ for\ seasonal\ workers|zouk\ voucher\ benefit\ for\ contract\ workers|zouk\ voucher\ benefits\ for\ contract\ workers|zouk\ voucher\ benefit\ for\ hybrid\ workers|zouk\ voucher\ benefits\ for\ hybrid\ workers|zouk\ voucher\ benefit\ options|zouk\ voucher\ benefits\ options|zouk\ voucher\ benefit\ option|zouk\ voucher\ benefit\ for\ volunteers|zouk\ voucher\ benefits\ for\ volunteers|zouk\ voucher\ benefits\?|zouk\ voucher\ benefits:|zouk\ voucher\ benefits\.|zouk\ voucher\ benefits!|zouk\ voucher\ benefits\)|zouk\ voucher\ benefit\ included\ for\ all|employees\ zouk\ voucher\ benefit|employees\ zouk\ voucher\ benefits|a\ zouk\ voucher\ benefit\ for\ employees|a\ zouk\ voucher\ benefit\ for\ staff|the\ zouk\ voucher\ benefit\ for\ employees|the\ zouk\ voucher\ benefit\ for\ staff|zouk\ voucher\ benefit\ for\ the\ whole\ team|zouk\ voucher\ benefits\ for\ the\ whole\ team|zouk\ voucher\ benefit\ for\ everybody|zouk\ voucher\ benefits\ for\ everybody|paid\ zouk\ voucher\ benefit|paid\ zouk\ voucher\ benefits|zouk\ voucher\ benefit\ reimbursement|zouk\ voucher\ benefits\ reimbursement|zouk\ voucher\ benefit\ for\ new\ staff|zouk\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ zouk\ voucher\ benefit|includes\ generous\ zouk\ voucher\ benefit|zouk\ voucher\ benefit\ for\ new\ employees|zouk\ voucher\ benefits\ for\ new\ employees|zouk\ voucher\ benefit\ for\ all|zouk\ voucher\ benefits\ for\ all|zouk\ voucher\ benefit\ for\ the\ staff|zouk\ voucher\ benefits\ for\ the\ staff|zouk\ voucher\ benefit\ for\ the\ employees|zouk\ voucher\ benefits\ for\ the\ employees|zouk\ voucher\ benefit\ for\ people|zouk\ voucher\ benefits\ for\ people|zouk\ voucher\ benefit\ for\ the\ office|zouk\ voucher\ benefits\ for\ the\ office|offers\ zouk\ voucher\ benefit|offers\ zouk\ voucher\ benefits|zouk\ voucher\ benefit\ at\ no\ cost|zouk\ voucher\ benefits\ at\ no\ cost|zouk\ voucher\ benefit\ annually|zouk\ voucher\ benefits\ annually|zouk\ voucher\ benefit\ yearly|zouk\ voucher\ benefits\ yearly|zouk\ voucher\ benefit\ for\ staff\ members|zouk\ voucher\ benefits\ for\ staff\ members|zouk\ voucher\ benefit\ of\ \$75|zouk\ voucher\ benefit\ of\ \$150|zouk\ voucher\ benefit\ of\ \$1000|yearly\ zouk\ voucher\ benefit|yearly\ zouk\ voucher\ benefits|we\ offer\ a\ zouk\ voucher\ benefit|we\ offer\ zouk\ voucher\ benefit|zouk\ voucher\ benefit\ applies|zouk\ voucher\ benefits\ apply|zouk\ voucher\ benefit\ eligibility|zouk\ voucher\ benefits\ eligibility|zouk\ voucher\ benefit\ for\ freelancers|zouk\ voucher\ benefits\ for\ freelancers|zouk\ voucher\ benefit\ for\ gig\ workers|zouk\ voucher\ benefit\ for\ shift\ workers|zouk\ voucher\ benefit\ for\ night\ staff|zouk\ voucher\ benefit\ for\ weekend\ staff|zouk\ voucher\ benefit\ for\ hourly\ staff|zouk\ voucher\ benefit\ for\ managers|zouk\ voucher\ benefit\ for\ directors|zouk\ voucher\ benefit\ for\ drivers|zouk\ voucher\ benefit\ for\ nurses|zouk\ voucher\ benefit\ for\ trainees|zouk\ voucher\ benefit\ for\ part\-time\ workers|zouk\ voucher\ benefits\ for\ part\-time\ workers|zouk\ voucher\ benefit\ for\ full\-time\ workers|zouk\ voucher\ benefits\ for\ full\-time\ workers|zouk\ voucher\ benefit\ for\ our\ contractors|zouk\ voucher\ benefits\ for\ our\ contractors|zouk\ voucher\ benefit\ of\ \$250|zouk\ voucher\ benefit\ of\ \$300|zouk\ voucher\ benefit\ worth\ \$100|zouk\ voucher\ benefit\ worth\ \$500|zouk\ voucher\ benefit\ up\ to\ \$100|zouk\ voucher\ benefits\ up\ to\ \$100|zouk\ voucher\ benefit\ \(monthly\)|zouk\ voucher\ benefits\ \(monthly\)|zouk\ voucher\ benefit\ \(remote\)|zouk\ voucher\ benefit\ \(for\ employees\)|zouk\ voucher\ benefit\ subsidy|zouk\ voucher\ benefit\ discount|zouk\ voucher\ benefit\ voucher|subsidized\ zouk\ voucher\ benefit|subsidized\ zouk\ voucher\ benefits|company\ zouk\ voucher\ benefit|company\ zouk\ voucher\ benefits|zouk\ voucher\ benefit\ –\ program|zouk\ voucher\ benefit\ –\ included|zouk\ voucher\ benefit!!|zouk\ voucher\ benefits!!|zouk\ voucher\ benefit!\?|zouk\ voucher\ benefit\ for\ students|zouk\ voucher\ benefits\ for\ students|zouk\ voucher\ benefit\ for\ learners|zouk\ voucher\ benefits\ for\ learners|zouk\ voucher\ benefit\ for\ pupils|zouk\ voucher\ benefit\ for\ teachers|zouk\ voucher\ benefit\ for\ parents|zouk\ voucher\ benefit\ for\ graduates|zouk\ voucher\ benefit\ for\ alumni|zouk\ voucher\ benefit\ for\ a\ student|student\ zouk\ voucher\ benefit|student\ zouk\ voucher\ benefits|zouk\ voucher\ benefit\ credit|zouk\ voucher\ benefits\ credit|zouk\ voucher\ benefit\ credits|zouk\ voucher\ benefit\ worth\ \$250|zouk\ voucher\ benefits\ worth\ \$250|zouk\ voucher\ benefit\ worth\ \$50|zouk\ voucher\ benefit\ worth\ \$200|zouk\ voucher\ benefit\ worth\ \$75|zouk\ voucher\ benefit\ worth\ \$150|zouk\ voucher\ benefit\ of\ \$500|zouk\ voucher\ benefits\ of\ \$500|zouk\ voucher\ benefit\ up\ to\ \$250|zouk\ voucher\ benefits\ up\ to\ \$250|zouk\ voucher\ benefit\ allowance|zouk\ voucher\ benefits\ allowance|zouk\ voucher\ benefit\ cashback|zouk\ voucher\ benefit\ rebate|zouk\ voucher\ benefit\ refund|zouk\ voucher\ benefit\-programs|zouk\ voucher\ benefits\-programs|zouk\ voucher\ benefit\-plans|zouk\ voucher\ benefit\-packages|zouk\ voucher\ benefit–program|zouk\ voucher\ benefit–programs|zouk\ voucher\ benefit–plan|zouk\ voucher\ benefit–plans|zouk\ voucher\ benefit–package|zouk\ voucher\ benefit–packages|zouk\ voucher\ benefits–program|zouk\ voucher\ benefits–programs|zouk\ voucher\ benefit—program|zouk\ voucher\ benefit—programs|zouk\ voucher\ benefit—plan|zouk\ voucher\ benefit—package|zouk\ voucher\ benefit\ \(staff\)|zouk\ voucher\ benefits\ \(staff\)|zouk\ voucher\ benefit\ \(employees\)|zouk\ voucher\ benefit\ \(team\)|zouk\ voucher\ benefit\ \(all\ staff\)|zouk\ voucher\ benefit\ \(everyone\)|zouk\ voucher\ benefit\ \(for\ staff\)|no\ zouk\ voucher\ benefit|no\ zouk\ voucher\ benefits|zouk\ voucher\ benefit\ policy|zouk\ voucher\ benefits\ policy|zouk\ voucher\ benefit\ policies|zouk\ voucher\ benefits–plan|zouk\ voucher\ benefits–plans|zouk\ voucher\ benefits–package|zouk\ voucher\ benefits–packages|zouk\ voucher\ benefits—program|zouk\ voucher\ benefits—programs|zouk\ voucher\ benefits—plan|zouk\ voucher\ benefits—plans|zouk\ voucher\ benefits—package|zouk\ voucher\ benefits—packages|zouk\ voucher\ benefit—plans|zouk\ voucher\ benefit—packages|zouk\ voucher\ benefit\-perk|zouk\ voucher\ benefit\-perks|zouk\ voucher\ benefits\-perk|zouk\ voucher\ benefit\-scheme|zouk\ voucher\ benefit\-schemes|zouk\ voucher\ benefit\-option|zouk\ voucher\ benefit\-options|zouk\ voucher\ benefit\-policy|zouk\ voucher\ benefit\-policies|zouk\ voucher\ benefit\-entitlement|zouk\ voucher\ benefit\-reimbursement|zouk\ voucher\ benefit\-stipend|zouk\ voucher\ benefit\-allowance|a\ zouk\ voucher\ benefit\ plan|a\ zouk\ voucher\ benefit\ plans|a\ zouk\ voucher\ benefit\ package|a\ zouk\ voucher\ benefit\ packages|a\ zouk\ voucher\ benefits\ plan|a\ zouk\ voucher\ benefits\ package|a\ zouk\ voucher\ benefit\ perk|a\ zouk\ voucher\ benefit\ scheme|a\ zouk\ voucher\ benefit\ policy|the\ zouk\ voucher\ benefit\ plan|the\ zouk\ voucher\ benefit\ package|the\ zouk\ voucher\ benefits\ plan|the\ zouk\ voucher\ benefits\ package|the\ zouk\ voucher\ benefit\ perk|the\ zouk\ voucher\ benefit\ scheme|zouk\ voucher\ benefit\ today|zouk\ voucher\ benefits\ today|zouk\ voucher\ benefit\ now|zouk\ voucher\ benefits\ now|zouk\ voucher\ benefit\ plan\ today|zouk\ voucher\ benefit\ program\ today|zouk\ voucher\ benefit\ of\ \$400|zouk\ voucher\ benefits\ of\ \$400|zouk\ voucher\ benefit\ worth\ \$400|zouk\ voucher\ benefits\ worth\ \$400|zouk\ voucher\ benefit\ up\ to\ \$400|zouk\ voucher\ benefits\ up\ to\ \$400|zouk\ voucher\ benefit\ of\ \$600|zouk\ voucher\ benefits\ of\ \$600|zouk\ voucher\ benefit\ worth\ \$600|zouk\ voucher\ benefits\ worth\ \$600|zouk\ voucher\ benefit\ up\ to\ \$600|zouk\ voucher\ benefits\ up\ to\ \$600|zouk\ voucher\ benefit\ of\ \$800|zouk\ voucher\ benefits\ of\ \$800|zouk\ voucher\ benefit\ worth\ \$800|zouk\ voucher\ benefits\ worth\ \$800|zouk\ voucher\ benefit\ up\ to\ \$800|zouk\ voucher\ benefits\ up\ to\ \$800|zouk\ voucher\ benefit\ for\ dads|zouk\ voucher\ benefits\ for\ dads|zouk\ voucher\ benefit\ for\ fathers|zouk\ voucher\ benefits\ for\ fathers|zouk\ voucher\ benefits\ for\ parents|zouk\ voucher\ benefit\ for\ crew|zouk\ voucher\ benefits\ for\ crew|zouk\ voucher\ benefit\ for\ aides|zouk\ voucher\ benefits\ for\ aides|zouk\ voucher\ benefit\ for\ temps|zouk\ voucher\ benefits\ for\ temps|zouk\ voucher\ benefit\ for\ helpers|zouk\ voucher\ benefits\ for\ helpers|zouk\ voucher\ benefit\ for\ apprentices|zouk\ voucher\ benefits\ for\ apprentices|zouk\ voucher\ benefit\ for\ applicants|zouk\ voucher\ benefits\ for\ applicants|zouk\ voucher\ benefit\ for\ candidates|zouk\ voucher\ benefits\ for\ candidates|zouk\ voucher\ benefit\ for\ executives|zouk\ voucher\ benefits\ for\ executives|zouk\ voucher\ benefit\ bonus|zouk\ voucher\ benefits\ bonus|zouk\ voucher\ benefit\ grant|zouk\ voucher\ benefits\ grant|zouk\ voucher\ benefit\ points|zouk\ voucher\ benefits\ points|zouk\ voucher\ benefit\ reward|zouk\ voucher\ benefits\ reward|zouk\ voucher\ benefit\ coverage|zouk\ voucher\ benefits\ coverage|zouk\ voucher\ benefit\ fund|zouk\ voucher\ benefits\ fund|zouk\ voucher\ benefit\ support|zouk\ voucher\ benefits\ support|additional\ zouk\ voucher\ benefit|additional\ zouk\ voucher\ benefits|extra\ zouk\ voucher\ benefit|extra\ zouk\ voucher\ benefits|zouk\ voucher\ benefit\ \$400|zouk\ voucher\ benefits\ \$400|zouk\ voucher\ benefit\ \$600|zouk\ voucher\ benefits\ \$600|zouk\ voucher\ benefit\ \$800|zouk\ voucher\ benefits\ \$800|zouk\ voucher\ benefit\ \$900|zouk\ voucher\ benefits\ \$900|zouk\ voucher\ benefit\ of\ \$900|zouk\ voucher\ benefits\ of\ \$900|zouk\ voucher\ benefit\ worth\ \$900|zouk\ voucher\ benefits\ worth\ \$900|zouk\ voucher\ benefit\ up\ to\ \$900|zouk\ voucher\ benefits\ up\ to\ \$900|zouk\ voucher\ benefit\ for\ moms|zouk\ voucher\ benefits\ for\ moms|zouk\ voucher\ benefit\ for\ mothers|zouk\ voucher\ benefits\ for\ mothers|zouk\ voucher\ benefit\ for\ kids|zouk\ voucher\ benefits\ for\ kids|zouk\ voucher\ benefit\ for\ children|zouk\ voucher\ benefits\ for\ children|zouk\ voucher\ benefit\ for\ seniors|zouk\ voucher\ benefits\ for\ seniors|zouk\ voucher\ benefit\ for\ retirees|zouk\ voucher\ benefits\ for\ retirees|zouk\ voucher\ benefit\ for\ veterans|zouk\ voucher\ benefits\ for\ veterans|zouk\ voucher\ benefit\ for\ spouses|zouk\ voucher\ benefits\ for\ spouses|zouk\ voucher\ benefit\ for\ partners|zouk\ voucher\ benefits\ for\ partners|zouk\ voucher\ benefit\ for\ families|zouk\ voucher\ benefits\ for\ families|zouk\ voucher\ benefit\ for\ dependents|zouk\ voucher\ benefits\ for\ dependents|zouk\ voucher\ benefit\ card|zouk\ voucher\ benefits\ card|zouk\ voucher\ benefit\ pass|zouk\ voucher\ benefits\ pass|zouk\ voucher\ benefit\ access|zouk\ voucher\ benefits\ access|zouk\ voucher\ benefit\ entry|zouk\ voucher\ benefits\ entry|zouk\ voucher\ benefit\ \$1000|zouk\ voucher\ benefits\ \$1000|zouk\ voucher\ benefit\ worth\ \$1000|zouk\ voucher\ benefits\ worth\ \$1000|zouk\ voucher\ benefit\ up\ to\ \$1000|zouk\ voucher\ benefits\ up\ to\ \$1000|zouk\ voucher\ benefit\ \$125|zouk\ voucher\ benefits\ \$125|zouk\ voucher\ benefit\ \$175|zouk\ voucher\ benefits\ \$175|zouk\ voucher\ benefit\ for\ grandparents|zouk\ voucher\ benefits\ for\ grandparents|zouk\ voucher\ benefit\ for\ toddlers|zouk\ voucher\ benefits\ for\ toddlers|zouk\ voucher\ benefit\ for\ infants|zouk\ voucher\ benefits\ for\ infants|zouk\ voucher\ benefit\ for\ babies|zouk\ voucher\ benefits\ for\ babies|zouk\ voucher\ benefit\ for\ teens|zouk\ voucher\ benefits\ for\ teens|zouk\ voucher\ benefit\ for\ teenagers|zouk\ voucher\ benefits\ for\ teenagers|zouk\ voucher\ benefit\ for\ adults|zouk\ voucher\ benefits\ for\ adults|zouk\ voucher\ benefit\ for\ women|zouk\ voucher\ benefits\ for\ women|zouk\ voucher\ benefit\ for\ men|zouk\ voucher\ benefits\ for\ men|zouk\ voucher\ benefit\ for\ girls|zouk\ voucher\ benefits\ for\ girls|zouk\ voucher\ benefit\ for\ boys|zouk\ voucher\ benefits\ for\ boys|zouk\ voucher\ benefit\ ticket|zouk\ voucher\ benefits\ ticket|zouk\ voucher\ benefits\ voucher|zouk\ voucher\ benefit\ membership|zouk\ voucher\ benefits\ membership|zouk\ voucher\ benefit\ subscription|zouk\ voucher\ benefits\ subscription|zouk\ voucher\ benefit\ \$1500|zouk\ voucher\ benefits\ \$1500|zouk\ voucher\ benefit\ worth\ \$1500|zouk\ voucher\ benefits\ worth\ \$1500|zouk\ voucher\ benefit\ up\ to\ \$1500|zouk\ voucher\ benefits\ up\ to\ \$1500|zouk\ voucher\ benefit\ \$225|zouk\ voucher\ benefits\ \$225|zouk\ voucher\ benefit\ \$275|zouk\ voucher\ benefits\ \$275|zouk\ voucher\ benefit\ is\ included|zouk\ voucher\ benefits\ are\ included|zouk\ voucher\ benefit\ is\ provided|zouk\ voucher\ benefits\ are\ provided|zouk\ voucher\ benefit\ \-\ included|zouk\ voucher\ benefits\ \-\ included|zouk\ voucher\ benefit\ \-\ provided|zouk\ voucher\ benefits\ \-\ provided|a\ monthly\ zouk\ voucher\ benefit|a\ monthly\ zouk\ voucher\ benefits|the\ monthly\ zouk\ voucher\ benefit|zouk\ voucher\ benefit\ per\ month|zouk\ voucher\ benefits\ per\ month|zouk\ voucher\ benefit\ per\ year|zouk\ voucher\ benefits\ per\ year|zouk\ voucher\ benefit\ \(worth\ \$100\)|zouk\ voucher\ benefits\ \(worth\ \$100\)|zouk\ voucher\ benefit\ \&\ more|zouk\ voucher\ benefits\ \&\ more|zouk\ voucher\ benefit\ from\ day\ one|zouk\ voucher\ benefits\ from\ day\ one|zouk\ voucher\ benefit\ for\ every\ employee|zouk\ voucher\ benefits\ for\ every\ employee|zouk\ voucher\ benefit\ for\ each\ employee|zouk\ voucher\ benefits\ for\ each\ employee|zouk\ voucher\ benefit\ for\ every\ worker|zouk\ voucher\ benefits\ for\ every\ worker|zouk\ voucher\ benefit\ for\ each\ worker|zouk\ voucher\ benefits\ for\ each\ worker|zouk\ voucher\ benefit\ for\ employee|zouk\ voucher\ benefits\ for\ employee|zouk\ voucher\ benefit\ for\ worker|zouk\ voucher\ benefits\ for\ worker|zouk\ voucher\ benefit\ for\ all\ the\ staff|zouk\ voucher\ benefits\ for\ all\ the\ staff|zouk\ voucher\ benefit\ for\ all\ the\ employees|zouk\ voucher\ benefits\ for\ all\ the\ employees|zouk\ voucher\ benefit\ perks|zouk\ voucher\ benefits\ perks|zouk\ voucher\ benefit\ weekly|zouk\ voucher\ benefits\ weekly|zouk\ voucher\ benefit\ \$700|zouk\ voucher\ benefits\ \$700|zouk\ voucher\ benefit\ \$500|zouk\ voucher\ benefits\ \$500|zouk\ voucher\ benefit\ worth\ \$950|zouk\ voucher\ benefits\ worth\ \$950|zouk\ voucher\ benefit\ worth\ \$700|zouk\ voucher\ benefits\ worth\ \$700|zouk\ voucher\ benefit\ up\ to\ \$700|zouk\ voucher\ benefits\ up\ to\ \$700|zouk\ voucher\ benefit\ for\ sons|zouk\ voucher\ benefits\ for\ sons|zouk\ voucher\ benefit\ for\ daughters|zouk\ voucher\ benefits\ for\ daughters|zouk\ voucher\ benefit\ for\ siblings|zouk\ voucher\ benefits\ for\ siblings|zouk\ voucher\ benefit\ for\ brothers|zouk\ voucher\ benefits\ for\ brothers|zouk\ voucher\ benefit\ for\ sisters|zouk\ voucher\ benefits\ for\ sisters|zouk\ voucher\ benefit\ for\ husbands|zouk\ voucher\ benefits\ for\ husbands|zouk\ voucher\ benefit\ for\ wives|zouk\ voucher\ benefits\ for\ wives|zouk\ voucher\ benefit\ for\ grandchildren|zouk\ voucher\ benefits\ for\ grandchildren|zouk\ voucher\ benefit\ for\ nieces|zouk\ voucher\ benefits\ for\ nieces|zouk\ voucher\ benefit\ for\ nephews|zouk\ voucher\ benefits\ for\ nephews|zouk\ voucher\ benefit\ for\ uncles|zouk\ voucher\ benefits\ for\ uncles|zouk\ voucher\ benefit\ for\ aunts|zouk\ voucher\ benefits\ for\ aunts|zouk\ voucher\ benefit\ for\ cousins|zouk\ voucher\ benefits\ for\ cousins|zouk\ voucher\ benefit\ wallet|zouk\ voucher\ benefits\ wallet|zouk\ voucher\ benefit\ gift|zouk\ voucher\ benefits\ gift|zouk\ voucher\ benefit\ coupon|zouk\ voucher\ benefits\ coupon|zouk\ voucher\ benefit\ deal|zouk\ voucher\ benefits\ deal|zouk\ voucher\ benefit\ credit\ card|zouk\ voucher\ benefits\ credit\ card|zouk\ voucher\ benefit\ gift\ card|zouk\ voucher\ benefits\ gift\ card|zouk\ voucher\ benefit\ \$2000|zouk\ voucher\ benefits\ \$2000|zouk\ voucher\ benefit\ worth\ \$2000|zouk\ voucher\ benefits\ worth\ \$2000|zouk\ voucher\ benefit\ up\ to\ \$2000|zouk\ voucher\ benefits\ up\ to\ \$2000|zouk\ voucher\ benefit\ \$325|zouk\ voucher\ benefits\ \$325|zouk\ voucher\ benefit\ \$375|zouk\ voucher\ benefits\ \$375|zouk\ voucher\ benefit…|zouk\ voucher\ benefits…|zouk\ voucher\ benefit\ …|zouk\ voucher\ benefits\ …|zouk\ voucher\ benefit\-|zouk\ voucher\ benefits\-|zouk\ voucher\ benefit\ \-|zouk\ voucher\ benefits\ \-|zouk\ voucher\ benefit–|zouk\ voucher\ benefits–|zouk\ voucher\ benefit—|zouk\ voucher\ benefits—|zouk\ voucher\ benefit\ wallet\ for\ employees|zouk\ voucher\ benefits\ wallet\ for\ employees|zouk\ voucher\ benefit\ wallet\ for\ staff|zouk\ voucher\ benefits\ wallet\ for\ staff|zouk\ voucher\ benefit\ for\ in\-laws|zouk\ voucher\ benefits\ for\ in\-laws|zouk\ voucher\ benefit\ for\ stepchildren|zouk\ voucher\ benefits\ for\ stepchildren|zouk\ voucher\ benefit\ for\ stepkids|zouk\ voucher\ benefits\ for\ stepkids|zouk\ voucher\ benefit\ for\ foster\ children|zouk\ voucher\ benefits\ for\ foster\ children|zouk\ voucher\ benefit\ for\ adopted\ children|zouk\ voucher\ benefits\ for\ adopted\ children|zouk\ voucher\ benefit\ for\ godchildren|zouk\ voucher\ benefits\ for\ godchildren|zouk\ voucher\ benefit\ for\ grandsons|zouk\ voucher\ benefits\ for\ grandsons|zouk\ voucher\ benefit\ for\ granddaughters|zouk\ voucher\ benefits\ for\ granddaughters|zouk\ voucher\ benefit\ for\ great\-grandchildren|zouk\ voucher\ benefits\ for\ great\-grandchildren|zouk\ voucher\ benefit\ for\ parents\-in\-law|zouk\ voucher\ benefits\ for\ parents\-in\-law|zouk\ voucher\ benefit\ for\ mothers\-in\-law|zouk\ voucher\ benefits\ for\ mothers\-in\-law|zouk\ voucher\ benefit\ for\ fathers\-in\-law|zouk\ voucher\ benefits\ for\ fathers\-in\-law|zouk\ voucher\ benefit\ for\ sisters\-in\-law|zouk\ voucher\ benefits\ for\ sisters\-in\-law|zouk\ voucher\ benefit\ for\ brothers\-in\-law|zouk\ voucher\ benefits\ for\ brothers\-in\-law|zouk\ voucher\ benefit\ check|zouk\ voucher\ benefits\ check|zouk\ voucher\ benefit\ payout|zouk\ voucher\ benefits\ payout|zouk\ voucher\ benefit\ app|zouk\ voucher\ benefits\ app|zouk\ voucher\ benefit\ portal|zouk\ voucher\ benefits\ portal|zouk\ voucher\ benefit\ account|zouk\ voucher\ benefits\ account|zouk\ voucher\ benefit\ balance|zouk\ voucher\ benefits\ balance|zouk\ voucher\ benefit\ \$2500|zouk\ voucher\ benefits\ \$2500|zouk\ voucher\ benefit\ worth\ \$2500|zouk\ voucher\ benefits\ worth\ \$2500|zouk\ voucher\ benefit\ up\ to\ \$2500|zouk\ voucher\ benefits\ up\ to\ \$2500|zouk\ voucher\ benefit\ \$100|zouk\ voucher\ benefits\ \$100|zouk\ voucher\ benefit\ \$425|zouk\ voucher\ benefits\ \$425|zouk\ voucher\ benefit\ \$475|zouk\ voucher\ benefits\ \$475|zouk\ voucher\ benefit\ each\ month|zouk\ voucher\ benefits\ each\ month|zouk\ voucher\ benefit\ every\ month|zouk\ voucher\ benefits\ every\ month|zouk\ voucher\ benefit\ each\ year|zouk\ voucher\ benefits\ each\ year|zouk\ voucher\ benefit\ every\ year|zouk\ voucher\ benefits\ every\ year|zouk\ voucher\ benefit\ each\ week|zouk\ voucher\ benefits\ each\ week|zouk\ voucher\ benefit\ every\ week|zouk\ voucher\ benefits\ every\ week|zouk\ voucher\ benefit\ each\ day|zouk\ voucher\ benefits\ each\ day|zouk\ voucher\ benefit\ every\ day|zouk\ voucher\ benefits\ every\ day|zouk\ voucher\ benefit\ per\ week|zouk\ voucher\ benefits\ per\ week|zouk\ voucher\ benefit\ per\ day|zouk\ voucher\ benefits\ per\ day|zouk\ voucher\ benefit;|zouk\ voucher\ benefits;|zouk\ voucher\ benefit,|zouk\ voucher\ benefits,|zouk\ voucher\ benefit\ check\ for\ employees|zouk\ voucher\ benefits\ check\ for\ employees|zouk\ voucher\ benefit\ account\ for\ staff|zouk\ voucher\ benefits\ account\ for\ staff|free\ zouk\ voucher\ benefits\ for\ all\ staff|free\ zouk\ voucher\ benefit\ for\ all\ employees|free\ zouk\ voucher\ benefits\ for\ all\ employees|free\ zouk\ voucher\ benefits\ for\ team|free\ zouk\ voucher\ benefit\ for\ volunteers|free\ zouk\ voucher\ benefits\ for\ volunteers|free\ zouk\ voucher\ benefit\ for\ workers|free\ zouk\ voucher\ benefits\ for\ workers|free\ zouk\ voucher\ benefit\ for\ everyone|free\ zouk\ voucher\ benefits\ for\ everyone|free\ zouk\ voucher\ benefit\ for\ team\ members|free\ zouk\ voucher\ benefits\ for\ team\ members|free\ zouk\ voucher\ benefit\ for\ colleagues|free\ zouk\ voucher\ benefits\ for\ colleagues|includes\ zouk\ voucher\ benefit\ for\ staff|includes\ zouk\ voucher\ benefits\ for\ staff|includes\ zouk\ voucher\ benefit\ for\ employees|includes\ zouk\ voucher\ benefits\ for\ employees|includes\ zouk\ voucher\ benefit\ for\ all\ staff|includes\ zouk\ voucher\ benefits\ for\ all\ staff|includes\ zouk\ voucher\ benefit\ for\ all\ employees|includes\ zouk\ voucher\ benefits\ for\ all\ employees|includes\ zouk\ voucher\ benefit\ for\ team|includes\ zouk\ voucher\ benefits\ for\ team|includes\ zouk\ voucher\ benefit\ for\ volunteers|includes\ zouk\ voucher\ benefits\ for\ volunteers|includes\ zouk\ voucher\ benefit\ for\ workers|includes\ zouk\ voucher\ benefits\ for\ workers|includes\ zouk\ voucher\ benefit\ for\ everyone|includes\ zouk\ voucher\ benefits\ for\ everyone|includes\ zouk\ voucher\ benefit\ for\ team\ members|includes\ zouk\ voucher\ benefits\ for\ team\ members|includes\ zouk\ voucher\ benefit\ for\ colleagues|includes\ zouk\ voucher\ benefits\ for\ colleagues|with\ zouk\ voucher\ benefit\ for\ staff|with\ zouk\ voucher\ benefits\ for\ staff|with\ zouk\ voucher\ benefit\ for\ employees|with\ zouk\ voucher\ benefits\ for\ employees|with\ zouk\ voucher\ benefit\ for\ all\ staff|with\ zouk\ voucher\ benefits\ for\ all\ staff|with\ zouk\ voucher\ benefit\ for\ all\ employees|with\ zouk\ voucher\ benefits\ for\ all\ employees|with\ zouk\ voucher\ benefit\ for\ team|with\ zouk\ voucher\ benefits\ for\ team|with\ zouk\ voucher\ benefit\ for\ volunteers|with\ zouk\ voucher\ benefits\ for\ volunteers|with\ zouk\ voucher\ benefit\ for\ workers|with\ zouk\ voucher\ benefits\ for\ workers|with\ zouk\ voucher\ benefit\ for\ everyone|with\ zouk\ voucher\ benefits\ for\ everyone|with\ zouk\ voucher\ benefit\ for\ team\ members|with\ zouk\ voucher\ benefits\ for\ team\ members|with\ zouk\ voucher\ benefit\ for\ colleagues|with\ zouk\ voucher\ benefits\ for\ colleagues|our\ zouk\ voucher\ benefits\ for\ employees|our\ zouk\ voucher\ benefit\ for\ all\ staff|our\ zouk\ voucher\ benefits\ for\ all\ staff|our\ zouk\ voucher\ benefit\ for\ all\ employees|our\ zouk\ voucher\ benefits\ for\ all\ employees|our\ zouk\ voucher\ benefits\ for\ team|our\ zouk\ voucher\ benefit\ for\ volunteers|our\ zouk\ voucher\ benefits\ for\ volunteers|our\ zouk\ voucher\ benefit\ for\ workers|our\ zouk\ voucher\ benefits\ for\ workers|our\ zouk\ voucher\ benefit\ for\ everyone|our\ zouk\ voucher\ benefits\ for\ everyone|our\ zouk\ voucher\ benefit\ for\ team\ members|our\ zouk\ voucher\ benefits\ for\ team\ members|our\ zouk\ voucher\ benefit\ for\ colleagues|our\ zouk\ voucher\ benefits\ for\ colleagues|your\ zouk\ voucher\ benefits\ for\ staff|your\ zouk\ voucher\ benefit\ for\ employees|your\ zouk\ voucher\ benefits\ for\ employees|your\ zouk\ voucher\ benefit\ for\ all\ staff|your\ zouk\ voucher\ benefits\ for\ all\ staff|your\ zouk\ voucher\ benefit\ for\ all\ employees|your\ zouk\ voucher\ benefits\ for\ all\ employees|your\ zouk\ voucher\ benefit\ for\ team|your\ zouk\ voucher\ benefits\ for\ team|your\ zouk\ voucher\ benefit\ for\ volunteers|your\ zouk\ voucher\ benefits\ for\ volunteers|your\ zouk\ voucher\ benefit\ for\ workers|your\ zouk\ voucher\ benefits\ for\ workers|your\ zouk\ voucher\ benefit\ for\ everyone|your\ zouk\ voucher\ benefits\ for\ everyone|your\ zouk\ voucher\ benefit\ for\ team\ members|your\ zouk\ voucher\ benefits\ for\ team\ members|your\ zouk\ voucher\ benefit\ for\ colleagues|your\ zouk\ voucher\ benefits\ for\ colleagues|zouk\ voucher\ benefit\ for\ widows|zouk\ voucher\ benefits\ for\ widows|zouk\ voucher\ benefit\ for\ widowers|zouk\ voucher\ benefits\ for\ widowers|zouk\ voucher\ benefit\ for\ orphans|zouk\ voucher\ benefits\ for\ orphans|zouk\ voucher\ benefit\ for\ foster\ parents|zouk\ voucher\ benefits\ for\ foster\ parents|zouk\ voucher\ benefit\ for\ single\ parents|zouk\ voucher\ benefits\ for\ single\ parents|zouk\ voucher\ benefit\ for\ new\ parents|zouk\ voucher\ benefits\ for\ new\ parents|zouk\ voucher\ benefit\ for\ expecting\ mothers|zouk\ voucher\ benefits\ for\ expecting\ mothers|zouk\ voucher\ benefit\ for\ pregnant\ women|zouk\ voucher\ benefits\ for\ pregnant\ women|zouk\ voucher\ benefit\ helpline|zouk\ voucher\ benefits\ helpline|zouk\ voucher\ benefit\ hotline|zouk\ voucher\ benefits\ hotline|zouk\ voucher\ benefit\ center|zouk\ voucher\ benefits\ center|zouk\ voucher\ benefit\ centre|zouk\ voucher\ benefits\ centre|zouk\ voucher\ benefit\ office|zouk\ voucher\ benefits\ office|zouk\ voucher\ benefit\ desk|zouk\ voucher\ benefits\ desk|zouk\ voucher\ benefit\ line|zouk\ voucher\ benefits\ line|zouk\ voucher\ benefit\ \$3000|zouk\ voucher\ benefits\ \$3000|zouk\ voucher\ benefit\ worth\ \$3000|zouk\ voucher\ benefits\ worth\ \$3000|zouk\ voucher\ benefit\ up\ to\ \$3000|zouk\ voucher\ benefits\ up\ to\ \$3000|zouk\ voucher\ benefit\ \$525|zouk\ voucher\ benefits\ \$525|zouk\ voucher\ benefit\ \$575|zouk\ voucher\ benefits\ \$575|zouk\ voucher\ benefit\ twice\ a\ month|zouk\ voucher\ benefits\ twice\ a\ month|zouk\ voucher\ benefit\ twice\ a\ year|zouk\ voucher\ benefits\ twice\ a\ year|zouk\ voucher\ benefit\ once\ a\ month|zouk\ voucher\ benefits\ once\ a\ month|zouk\ voucher\ benefit\ once\ a\ year|zouk\ voucher\ benefits\ once\ a\ year|zouk\ voucher\ benefit\.\.|zouk\ voucher\ benefits\.\.|free\ zouk\-voucher\ benefit|free\ zouk\-voucher\ benefits|includes\ zouk\-voucher\ benefit|includes\ zouk\-voucher\ benefits|with\ zouk\-voucher\ benefit|with\ zouk\-voucher\ benefits|our\ zouk\-voucher\ benefit|our\ zouk\-voucher\ benefits|your\ zouk\-voucher\ benefit|your\ zouk\-voucher\ benefits|a\ zouk\-voucher\ benefits|the\ zouk\-voucher\ benefit|monthly\ zouk\-voucher\ benefit|monthly\ zouk\-voucher\ benefits|annual\ zouk\-voucher\ benefit|annual\ zouk\-voucher\ benefits|generous\ zouk\-voucher\ benefit|generous\ zouk\-voucher\ benefits|paid\ zouk\-voucher\ benefit|paid\ zouk\-voucher\ benefits|zouk\-voucher\ benefits\ for\ employees|zouk\-voucher\ benefits\ for\ all\ staff|zouk\-voucher\ benefits\ for\ all\ employees|zouk\-voucher\ benefits\ for\ team|zouk\-voucher\ benefit\ for\ volunteers|zouk\-voucher\ benefits\ for\ volunteers|zouk\-voucher\ benefit\ for\ workers|zouk\-voucher\ benefits\ for\ workers|zouk\-voucher\ benefit\ for\ everyone|zouk\-voucher\ benefits\ for\ everyone|zouk\-voucher\ benefit\ for\ team\ members|zouk\-voucher\ benefits\ for\ team\ members|zouk\-voucher\ benefit\ for\ colleagues|zouk\-voucher\ benefits\ for\ colleagues|zouk\-voucher\ benefit\ for\ contractors|zouk\-voucher\ benefits\ for\ contractors|zouk\-voucher\ benefit\ for\ interns|zouk\-voucher\ benefits\ for\ interns|zouk\-voucher\ benefit\ package|zouk\-voucher\ benefits\ package|zouk\-voucher\ benefit\ scheme|zouk\-voucher\ benefits\ scheme|zouk\-voucher\ benefit\ policy|zouk\-voucher\ benefits\ policy|zouk\-voucher\ benefit\ perk|zouk\-voucher\ benefits\ perk|zouk\-voucher\ benefit\ options|zouk\-voucher\ benefits\ options|zouk\ voucher\ benefit\ \$3500|zouk\ voucher\ benefits\ \$3500|zouk\ voucher\ benefit\ worth\ \$3500|zouk\ voucher\ benefits\ worth\ \$3500|zouk\ voucher\ benefit\ up\ to\ \$3500|zouk\ voucher\ benefits\ up\ to\ \$3500|zouk\ voucher\ benefit\ \$625|zouk\ voucher\ benefits\ \$625|zouk\ voucher\ benefit\ \$675|zouk\ voucher\ benefits\ \$675|zouk\ voucher\ benefit\ for\ stepparents|zouk\ voucher\ benefits\ for\ stepparents|zouk\ voucher\ benefit\ for\ stepmothers|zouk\ voucher\ benefits\ for\ stepmothers|zouk\ voucher\ benefit\ for\ stepfathers|zouk\ voucher\ benefits\ for\ stepfathers|zouk\ voucher\ benefit\ for\ godparents|zouk\ voucher\ benefits\ for\ godparents|zouk\ voucher\ benefit\ for\ godmothers|zouk\ voucher\ benefits\ for\ godmothers|zouk\ voucher\ benefit\ for\ godfathers|zouk\ voucher\ benefits\ for\ godfathers|zouk\ voucher\ benefit\ for\ boyfriends|zouk\ voucher\ benefits\ for\ boyfriends|zouk\ voucher\ benefit\ for\ girlfriends|zouk\ voucher\ benefits\ for\ girlfriends|zouk\ voucher\ benefit\ marketplace|zouk\ voucher\ benefits\ marketplace|zouk\ voucher\ benefit\ store|zouk\ voucher\ benefits\ store|zouk\ voucher\ benefit\ shop|zouk\ voucher\ benefits\ shop|zouk\ voucher\ benefit\ catalog|zouk\ voucher\ benefits\ catalog|zouk\ voucher\ benefit\ catalogue|zouk\ voucher\ benefits\ catalogue|zouk\ voucher\ benefit\ directory|zouk\ voucher\ benefits\ directory|zouk\ voucher\ benefit\ guide|zouk\ voucher\ benefits\ guide|zouk\ voucher\ benefit\ handbook|zouk\ voucher\ benefits\ handbook|zouk\ voucher\ benefit\ every\ other\ month|zouk\ voucher\ benefits\ every\ other\ month|zouk\ voucher\ benefit\ every\ other\ year|zouk\ voucher\ benefits\ every\ other\ year|zouk\ voucher\ benefit\ every\ other\ week|zouk\ voucher\ benefits\ every\ other\ week|zouk\ voucher\ benefit\ twice\ weekly|zouk\ voucher\ benefits\ twice\ weekly|zouk\ voucher\ benefit\ twice\ monthly|zouk\ voucher\ benefits\ twice\ monthly|zouk\ voucher\ benefit\ twice\ yearly|zouk\ voucher\ benefits\ twice\ yearly|zouk\ voucher\ benefit\ once\ weekly|zouk\ voucher\ benefits\ once\ weekly|zouk\ voucher\ benefits\.\.\.|"zouk\ voucher\ benefit"|"zouk\ voucher\ benefits"|'zouk\ voucher\ benefit'|'zouk\ voucher\ benefits'|“zouk\ voucher\ benefit”|“zouk\ voucher\ benefits”|‘zouk\ voucher\ benefit’|‘zouk\ voucher\ benefits’|\[zouk\ voucher\ benefit\]|\[zouk\ voucher\ benefits\]|\{zouk\ voucher\ benefit\}|\{zouk\ voucher\ benefits\}|«zouk\ voucher\ benefit»|«zouk\ voucher\ benefits»|\(zouk\ voucher\ benefit|\(zouk\ voucher\ benefits|\[zouk\ voucher\ benefit|\[zouk\ voucher\ benefits|zouk​\ voucher\ benefit|zouk​\ voucher\ benefits|zouk\ voucher\ bene​fit|zouk\ voucher\ bene​fits|zouk‌\ voucher\ benefit|zouk‌\ voucher\ benefits|zouk\ voucher\ bene‌fit|zouk\ voucher\ bene‌fits|zouk‍\ voucher\ benefit|zouk‍\ voucher\ benefits|zouk\ voucher\ bene‍fit|zouk\ voucher\ bene‍fits|zouk­\ voucher\ benefit|zouk­\ voucher\ benefits|zouk\ voucher\ bene­fit|zouk\ voucher\ bene­fits|zouk⁠\ voucher\ benefit|zouk⁠\ voucher\ benefits|zouk\ voucher\ bene⁠fit|zouk\ voucher\ bene⁠fits|zouk﻿\ voucher\ benefit|zouk﻿\ voucher\ benefits|zouk\ voucher\ bene﻿fit|zouk\ voucher\ bene﻿fits|zouk\ voucher\ benefit\ \&\ perks|zouk\ voucher\ benefits\ \&\ perks|zouk\ voucher\ benefit\ \+\ perks|zouk\ voucher\ benefits\ \+\ perks|zouk\ voucher\ benefit\ \&\ benefits|zouk\ voucher\ benefits\ \&\ benefits|zouk\ voucher\ benefit\ \+\ benefits|zouk\ voucher\ benefits\ \+\ benefits|zouk\ voucher\ benefit\ \&\ extras|zouk\ voucher\ benefits\ \&\ extras|zouk\ voucher\ benefit\ \+\ extras|zouk\ voucher\ benefits\ \+\ extras|plus\ zouk\ voucher\ benefit|plus\ zouk\ voucher\ benefits|plus\ zouk\ voucher\ benefit\ program|plus\ zouk\ voucher\ benefits\ program|also\ zouk\ voucher\ benefit|also\ zouk\ voucher\ benefits|also\ zouk\ voucher\ benefit\ program|also\ zouk\ voucher\ benefits\ program|our\ zouk\ voucher\ benefit\ scheme|our\ zouk\ voucher\ benefits\ scheme|our\ zouk\ voucher\ benefit\ perk|our\ zouk\ voucher\ benefits\ perk|your\ zouk\ voucher\ benefits\ program|your\ zouk\ voucher\ benefits\ plan|your\ zouk\ voucher\ benefit\ package|your\ zouk\ voucher\ benefits\ package|your\ zouk\ voucher\ benefit\ scheme|your\ zouk\ voucher\ benefits\ scheme|your\ zouk\ voucher\ benefit\ perk|your\ zouk\ voucher\ benefits\ perk|the\ zouk\ voucher\ benefits\ program|the\ zouk\ voucher\ benefits\ scheme|the\ zouk\ voucher\ benefits\ perk|a\ zouk\ voucher\ benefits\ scheme|a\ zouk\ voucher\ benefits\ perk|free\ zouk\ voucher\ benefit\ package|free\ zouk\ voucher\ benefits\ package|free\ zouk\ voucher\ benefit\ scheme|free\ zouk\ voucher\ benefits\ scheme|free\ zouk\ voucher\ benefit\ perk|free\ zouk\ voucher\ benefits\ perk|staff\ zouk\ voucher\ benefits\ program|staff\ zouk\ voucher\ benefit\ plan|staff\ zouk\ voucher\ benefits\ plan|staff\ zouk\ voucher\ benefit\ package|staff\ zouk\ voucher\ benefits\ package|staff\ zouk\ voucher\ benefit\ scheme|staff\ zouk\ voucher\ benefits\ scheme|staff\ zouk\ voucher\ benefit\ perk|staff\ zouk\ voucher\ benefits\ perk|employee\ zouk\ voucher\ benefits\ plan|employee\ zouk\ voucher\ benefit\ package|employee\ zouk\ voucher\ benefits\ package|employee\ zouk\ voucher\ benefit\ scheme|employee\ zouk\ voucher\ benefits\ scheme|employee\ zouk\ voucher\ benefit\ perk|employee\ zouk\ voucher\ benefits\ perk|monthly\ zouk\ voucher\ benefit\ scheme|monthly\ zouk\ voucher\ benefits\ scheme|monthly\ zouk\ voucher\ benefit\ perk|monthly\ zouk\ voucher\ benefits\ perk|annual\ zouk\ voucher\ benefits\ program|annual\ zouk\ voucher\ benefits\ plan|annual\ zouk\ voucher\ benefits\ package|annual\ zouk\ voucher\ benefit\ scheme|annual\ zouk\ voucher\ benefits\ scheme|annual\ zouk\ voucher\ benefit\ perk|annual\ zouk\ voucher\ benefits\ perk|generous\ zouk\ voucher\ benefits\ plan|generous\ zouk\ voucher\ benefits\ package|generous\ zouk\ voucher\ benefit\ scheme|generous\ zouk\ voucher\ benefits\ scheme|generous\ zouk\ voucher\ benefit\ perk|generous\ zouk\ voucher\ benefits\ perk|paid\ zouk\ voucher\ benefit\ program|paid\ zouk\ voucher\ benefits\ program|paid\ zouk\ voucher\ benefit\ plan|paid\ zouk\ voucher\ benefits\ plan|paid\ zouk\ voucher\ benefit\ package|paid\ zouk\ voucher\ benefits\ package|paid\ zouk\ voucher\ benefit\ scheme|paid\ zouk\ voucher\ benefits\ scheme|paid\ zouk\ voucher\ benefit\ perk|paid\ zouk\ voucher\ benefits\ perk|includes\ zouk\ voucher\ benefits\ program|includes\ zouk\ voucher\ benefit\ plan|includes\ zouk\ voucher\ benefits\ plan|includes\ zouk\ voucher\ benefit\ package|includes\ zouk\ voucher\ benefits\ package|includes\ zouk\ voucher\ benefit\ scheme|includes\ zouk\ voucher\ benefits\ scheme|includes\ zouk\ voucher\ benefit\ perk|includes\ zouk\ voucher\ benefits\ perk|with\ zouk\ voucher\ benefit\ program|with\ zouk\ voucher\ benefits\ program|with\ zouk\ voucher\ benefit\ plan|with\ zouk\ voucher\ benefits\ plan|with\ zouk\ voucher\ benefit\ package|with\ zouk\ voucher\ benefits\ package|with\ zouk\ voucher\ benefit\ scheme|with\ zouk\ voucher\ benefits\ scheme|with\ zouk\ voucher\ benefit\ perk|with\ zouk\ voucher\ benefits\ perk|zouk\ voucher\ benefit\ for\ fiances|zouk\ voucher\ benefits\ for\ fiances|zouk\ voucher\ benefit\ for\ fiancees|zouk\ voucher\ benefits\ for\ fiancees|zouk\ voucher\ benefit\ for\ roommates|zouk\ voucher\ benefits\ for\ roommates|zouk\ voucher\ benefit\ for\ housemates|zouk\ voucher\ benefits\ for\ housemates|zouk\ voucher\ benefit\ for\ neighbors|zouk\ voucher\ benefits\ for\ neighbors|zouk\ voucher\ benefit\ for\ neighbours|zouk\ voucher\ benefits\ for\ neighbours|zouk\ voucher\ benefit\ for\ guests|zouk\ voucher\ benefits\ for\ guests|zouk\ voucher\ benefit\ for\ visitors|zouk\ voucher\ benefits\ for\ visitors|zouk\ voucher\ benefit\ lounge|zouk\ voucher\ benefits\ lounge|zouk\ voucher\ benefit\ room|zouk\ voucher\ benefits\ room|zouk\ voucher\ benefit\ space|zouk\ voucher\ benefits\ space|zouk\ voucher\ benefit\ area|zouk\ voucher\ benefits\ area|zouk\ voucher\ benefit\ zone|zouk\ voucher\ benefits\ zone|zouk\ voucher\ benefit\ corner|zouk\ voucher\ benefits\ corner|zouk\ voucher\ benefit\ hub|zouk\ voucher\ benefits\ hub|zouk\ voucher\ benefit\ club|zouk\ voucher\ benefits\ club|zouk\ voucher\ benefit\ \$4000|zouk\ voucher\ benefits\ \$4000|zouk\ voucher\ benefit\ worth\ \$4000|zouk\ voucher\ benefits\ worth\ \$4000|zouk\ voucher\ benefit\ up\ to\ \$4000|zouk\ voucher\ benefits\ up\ to\ \$4000|zouk\ voucher\ benefit\ \$725|zouk\ voucher\ benefits\ \$725|zouk\ voucher\ benefit\ \$775|zouk\ voucher\ benefits\ \$775|zouk\ voucher\ benefit\ every\ fortnight|zouk\ voucher\ benefits\ every\ fortnight|zouk\ voucher\ benefit\ fortnightly|zouk\ voucher\ benefits\ fortnightly|zouk\ voucher\ benefit\ biweekly|zouk\ voucher\ benefits\ biweekly|zouk\ voucher\ benefit\ every\ two\ weeks|zouk\ voucher\ benefits\ every\ two\ weeks|zouk\ voucher\ benefit\ every\ two\ months|zouk\ voucher\ benefits\ every\ two\ months|zouk\ voucher\ benefit\~|zouk\ voucher\ benefits\~|zouk\ voucher\ benefit\*|zouk\ voucher\ benefits\*|zouk\ voucher\ benefit\ for\ landlords|zouk\ voucher\ benefits\ for\ landlords|zouk\ voucher\ benefit\ for\ landladies|zouk\ voucher\ benefits\ for\ landladies|zouk\ voucher\ benefit\ for\ tenants|zouk\ voucher\ benefits\ for\ tenants|zouk\ voucher\ benefit\ for\ renters|zouk\ voucher\ benefits\ for\ renters|zouk\ voucher\ benefit\ for\ homeowners|zouk\ voucher\ benefits\ for\ homeowners|zouk\ voucher\ benefit\ for\ residents|zouk\ voucher\ benefits\ for\ residents|zouk\ voucher\ benefit\ for\ occupants|zouk\ voucher\ benefits\ for\ occupants|zouk\ voucher\ benefit\ for\ dwellers|zouk\ voucher\ benefits\ for\ dwellers|zouk\ voucher\ benefit\ for\ lodgers|zouk\ voucher\ benefits\ for\ lodgers|zouk\ voucher\ benefit\ for\ boarders|zouk\ voucher\ benefits\ for\ boarders|zouk\ voucher\ benefit\ arena|zouk\ voucher\ benefits\ arena|zouk\ voucher\ benefit\ stadium|zouk\ voucher\ benefits\ stadium|zouk\ voucher\ benefit\ venue|zouk\ voucher\ benefits\ venue|zouk\ voucher\ benefit\ campus|zouk\ voucher\ benefits\ campus|zouk\ voucher\ benefit\ facility|zouk\ voucher\ benefits\ facility|zouk\ voucher\ benefit\ complex|zouk\ voucher\ benefits\ complex|zouk\ voucher\ benefit\ pavilion|zouk\ voucher\ benefits\ pavilion|zouk\ voucher\ benefit\ terrace|zouk\ voucher\ benefits\ terrace|zouk\ voucher\ benefit\ balcony|zouk\ voucher\ benefits\ balcony|zouk\ voucher\ benefit\ deck|zouk\ voucher\ benefits\ deck|zouk\ voucher\ benefit\ patio|zouk\ voucher\ benefits\ patio|zouk\ voucher\ benefit\ \$4500|zouk\ voucher\ benefits\ \$4500|zouk\ voucher\ benefit\ worth\ \$4500|zouk\ voucher\ benefits\ worth\ \$4500|zouk\ voucher\ benefit\ up\ to\ \$4500|zouk\ voucher\ benefits\ up\ to\ \$4500|zouk\ voucher\ benefit\ \$825|zouk\ voucher\ benefits\ \$825|zouk\ voucher\ benefit\ \$875|zouk\ voucher\ benefits\ \$875|zouk\ voucher\ benefit\ each\ quarter|zouk\ voucher\ benefits\ each\ quarter|zouk\ voucher\ benefit\ per\ quarter|zouk\ voucher\ benefits\ per\ quarter|zouk\ voucher\ benefit\ every\ semester|zouk\ voucher\ benefits\ every\ semester|zouk\ voucher\ benefit\ each\ semester|zouk\ voucher\ benefits\ each\ semester|zouk\ voucher\ benefit\ per\ semester|zouk\ voucher\ benefits\ per\ semester|zouk\ voucher\ benefit\ every\ trimester|zouk\ voucher\ benefits\ every\ trimester|zouk\ voucher\ benefit\^|zouk\ voucher\ benefits\^|zouk\ voucher\ benefit\#|zouk\ voucher\ benefits\#|zouk\ voucher\ benefit@|zouk\ voucher\ benefits@|•zouk\ voucher\ benefit|•zouk\ voucher\ benefits|\*\ zouk\ voucher\ benefit|\*\ zouk\ voucher\ benefits|>\ zouk\ voucher\ benefit|>\ zouk\ voucher\ benefits|—\ zouk\ voucher\ benefit|—\ zouk\ voucher\ benefits|–\ zouk\ voucher\ benefit|–\ zouk\ voucher\ benefits|enjoy\ zouk\ voucher\ benefit|enjoy\ zouk\ voucher\ benefits|enjoy\ zouk\ voucher\ benefit\ program|enjoy\ zouk\ voucher\ benefits\ program|get\ zouk\ voucher\ benefit|get\ zouk\ voucher\ benefits|get\ zouk\ voucher\ benefit\ program|get\ zouk\ voucher\ benefits\ program|receive\ zouk\ voucher\ benefit|receive\ zouk\ voucher\ benefits|receive\ zouk\ voucher\ benefit\ program|receive\ zouk\ voucher\ benefits\ program|offering\ zouk\ voucher\ benefit|offering\ zouk\ voucher\ benefits|offering\ zouk\ voucher\ benefit\ program|offering\ zouk\ voucher\ benefits\ program|providing\ zouk\ voucher\ benefit|providing\ zouk\ voucher\ benefits|providing\ zouk\ voucher\ benefit\ program|providing\ zouk\ voucher\ benefits\ program|featuring\ zouk\ voucher\ benefit|featuring\ zouk\ voucher\ benefits|featuring\ zouk\ voucher\ benefit\ program|featuring\ zouk\ voucher\ benefits\ program|zouk\ voucher\ benefit\ \&\ rewards|zouk\ voucher\ benefits\ \&\ rewards|zouk\ voucher\ benefit\ \+\ rewards|zouk\ voucher\ benefits\ \+\ rewards|zouk\ voucher\ benefit\ \&\ savings|zouk\ voucher\ benefits\ \&\ savings|zouk\ voucher\ benefit\ \+\ savings|zouk\ voucher\ benefits\ \+\ savings|zouk\ voucher\ benefit\ \&\ discounts|zouk\ voucher\ benefits\ \&\ discounts|zouk\ voucher\ benefit\ \+\ discounts|zouk\ voucher\ benefits\ \+\ discounts|‹zouk\ voucher\ benefit›|‹zouk\ voucher\ benefits›|„zouk\ voucher\ benefit“|„zouk\ voucher\ benefits“|〈zouk\ voucher\ benefit〉|〈zouk\ voucher\ benefits〉|​zouk\ voucher\ benefit|​zouk\ voucher\ benefits|zouk\ voucher\ benefit​|zouk\ voucher\ benefits​|⁠zouk\ voucher\ benefit|⁠zouk\ voucher\ benefits|zouk\ voucher\ benefit⁠|zouk\ voucher\ benefits⁠|﻿zouk\ voucher\ benefit|﻿zouk\ voucher\ benefits|zouk\ voucher\ benefit﻿|zouk\ voucher\ benefits﻿|great\ zouk\ voucher\ benefit|great\ zouk\ voucher\ benefits|great\ zouk\ voucher\ benefit\ program|discounted\ zouk\ voucher\ benefit|discounted\ zouk\ voucher\ benefits|discounted\ zouk\ voucher\ benefit\ program|employer\-paid\ zouk\ voucher\ benefit|employer\-paid\ zouk\ voucher\ benefits|employer\-paid\ zouk\ voucher\ benefit\ program|company\-paid\ zouk\ voucher\ benefit|company\-paid\ zouk\ voucher\ benefits|company\-paid\ zouk\ voucher\ benefit\ program|exclusive\ zouk\ voucher\ benefit|exclusive\ zouk\ voucher\ benefits|exclusive\ zouk\ voucher\ benefit\ program|premium\ zouk\ voucher\ benefit|premium\ zouk\ voucher\ benefits|premium\ zouk\ voucher\ benefit\ program|zouk\ voucher\ benefit\ after\ probation|zouk\ voucher\ benefits\ after\ probation|zouk\ voucher\ benefit\ for\ part\-time\ employees|zouk\ voucher\ benefits\ for\ part\-time\ employees|zouk\ voucher\ benefit\ for\ full\-time\ employees|zouk\ voucher\ benefits\ for\ full\-time\ employees|zouk\ voucher\ benefit\?\?|zouk\ voucher\ benefits\?\?|zouk\ voucher\ benefits!\?|zouk\ voucher\ benefit\ for\ customers|zouk\ voucher\ benefits\ for\ customers|zouk\ voucher\ benefit\ for\ clients|zouk\ voucher\ benefits\ for\ clients|zouk\ voucher\ benefits\ for\ members|zouk\ voucher\ benefit\ for\ subscribers|zouk\ voucher\ benefits\ for\ subscribers|zouk\ voucher\ benefit\ for\ patrons|zouk\ voucher\ benefits\ for\ patrons|zouk\ voucher\ benefit\ for\ shoppers|zouk\ voucher\ benefits\ for\ shoppers|zouk\ voucher\ benefit\ for\ buyers|zouk\ voucher\ benefits\ for\ buyers|zouk\ voucher\ benefit\ for\ users|zouk\ voucher\ benefits\ for\ users|zouk\ voucher\ benefit\ studio|zouk\ voucher\ benefits\ studio|zouk\ voucher\ benefit\ gymnasium|zouk\ voucher\ benefits\ gymnasium|zouk\ voucher\ benefit\ courtyard|zouk\ voucher\ benefits\ courtyard|zouk\ voucher\ benefit\ garden|zouk\ voucher\ benefits\ garden|zouk\ voucher\ benefit\ rooftop|zouk\ voucher\ benefits\ rooftop|zouk\ voucher\ benefit\ clubhouse|zouk\ voucher\ benefits\ clubhouse|zouk\ voucher\ benefit\ lodge|zouk\ voucher\ benefits\ lodge|zouk\ voucher\ benefit\ resort|zouk\ voucher\ benefits\ resort|zouk\ voucher\ benefit\ \$5000|zouk\ voucher\ benefits\ \$5000|zouk\ voucher\ benefit\ worth\ \$5000|zouk\ voucher\ benefits\ worth\ \$5000|zouk\ voucher\ benefit\ up\ to\ \$5000|zouk\ voucher\ benefits\ up\ to\ \$5000|zouk\ voucher\ benefit\ \$925|zouk\ voucher\ benefits\ \$925|zouk\ voucher\ benefit\ \$975|zouk\ voucher\ benefits\ \$975|zouk\ voucher\ benefit\ per\ annum|zouk\ voucher\ benefits\ per\ annum|zouk\ voucher\ benefit\ each\ trimester|zouk\ voucher\ benefits\ each\ trimester|zouk\ voucher\ benefit\ per\ trimester|zouk\ voucher\ benefits\ per\ trimester|zouk\ voucher\ benefit\ every\ academic\ year|zouk\ voucher\ benefits\ every\ academic\ year|zouk\ voucher\ benefit\ each\ academic\ year|zouk\ voucher\ benefits\ each\ academic\ year|claim\ zouk\ voucher\ benefit|claim\ zouk\ voucher\ benefits|redeem\ zouk\ voucher\ benefit|redeem\ zouk\ voucher\ benefits|unlock\ zouk\ voucher\ benefit|unlock\ zouk\ voucher\ benefits|access\ zouk\ voucher\ benefit|access\ zouk\ voucher\ benefits|explore\ zouk\ voucher\ benefit|explore\ zouk\ voucher\ benefits|discover\ zouk\ voucher\ benefit|discover\ zouk\ voucher\ benefits|zouk\ voucher\ benefit\ \&\ bonuses|zouk\ voucher\ benefits\ \&\ bonuses|zouk\ voucher\ benefit\ \+\ bonuses|zouk\ voucher\ benefits\ \+\ bonuses|zouk\ voucher\ benefit\ \&\ offers|zouk\ voucher\ benefits\ \&\ offers|zouk\ voucher\ benefit\ \+\ offers|zouk\ voucher\ benefits\ \+\ offers|zouk\ voucher\ benefit\ \&\ deals|zouk\ voucher\ benefits\ \&\ deals|zouk\ voucher\ benefit\ \+\ deals|zouk\ voucher\ benefits\ \+\ deals|《zouk\ voucher\ benefit》|《zouk\ voucher\ benefits》|「zouk\ voucher\ benefit」|「zouk\ voucher\ benefits」|【zouk\ voucher\ benefit】|【zouk\ voucher\ benefits】|zouk\ voucher\ benefit%|zouk\ voucher\ benefits%|amazing\ zouk\ voucher\ benefit|amazing\ zouk\ voucher\ benefits|amazing\ zouk\ voucher\ benefit\ program|wonderful\ zouk\ voucher\ benefit|wonderful\ zouk\ voucher\ benefits|wonderful\ zouk\ voucher\ benefit\ program|outstanding\ zouk\ voucher\ benefit|outstanding\ zouk\ voucher\ benefits|outstanding\ zouk\ voucher\ benefit\ program|exceptional\ zouk\ voucher\ benefit|exceptional\ zouk\ voucher\ benefits|exceptional\ zouk\ voucher\ benefit\ program|special\ zouk\ voucher\ benefit|special\ zouk\ voucher\ benefits|special\ zouk\ voucher\ benefit\ program|unique\ zouk\ voucher\ benefit|unique\ zouk\ voucher\ benefits|unique\ zouk\ voucher\ benefit\ program|\$200\ zouk\ voucher\ benefit|\$200\ zouk\ voucher\ benefits|\$500\ zouk\ voucher\ benefit|\$500\ zouk\ voucher\ benefits|zouk\ voucher\ benefit\ up\ to\ \$500|zouk\ voucher\ benefits\ up\ to\ \$500|zouk\ voucher\ benefit\ on\ fridays|zouk\ voucher\ benefits\ on\ fridays|zouk\ voucher\ benefit\ on\ weekends|zouk\ voucher\ benefits\ on\ weekends|zouk\ voucher\ benefit\ every\ friday|zouk\ voucher\ benefit\ each\ friday|zouk\ voucher\ benefit\ for\ athletes|zouk\ voucher\ benefits\ for\ athletes|zouk\ voucher\ benefit\ for\ players|zouk\ voucher\ benefits\ for\ players|zouk\ voucher\ benefit\ for\ coaches|zouk\ voucher\ benefits\ for\ coaches|zouk\ voucher\ benefit\ for\ referees|zouk\ voucher\ benefits\ for\ referees|zouk\ voucher\ benefit\ for\ spectators|zouk\ voucher\ benefits\ for\ spectators|zouk\ voucher\ benefit\ for\ fans|zouk\ voucher\ benefits\ for\ fans|zouk\ voucher\ benefit\ for\ supporters|zouk\ voucher\ benefits\ for\ supporters|zouk\ voucher\ benefit\ field|zouk\ voucher\ benefits\ field|zouk\ voucher\ benefit\ court|zouk\ voucher\ benefits\ court|zouk\ voucher\ benefit\ pitch|zouk\ voucher\ benefits\ pitch|zouk\ voucher\ benefit\ rink|zouk\ voucher\ benefits\ rink|zouk\ voucher\ benefit\ pool|zouk\ voucher\ benefits\ pool|zouk\ voucher\ benefit\ track|zouk\ voucher\ benefits\ track|zouk\ voucher\ benefit\ trail|zouk\ voucher\ benefits\ trail|zouk\ voucher\ benefit\ beach|zouk\ voucher\ benefits\ beach|zouk\ voucher\ benefit\ \$5500|zouk\ voucher\ benefits\ \$5500|zouk\ voucher\ benefit\ worth\ \$5500|zouk\ voucher\ benefits\ worth\ \$5500|zouk\ voucher\ benefit\ up\ to\ \$5500|zouk\ voucher\ benefits\ up\ to\ \$5500|zouk\ voucher\ benefit\ \$1025|zouk\ voucher\ benefits\ \$1025|zouk\ voucher\ benefit\ \$1075|zouk\ voucher\ benefits\ \$1075|zouk\ voucher\ benefit\ each\ season|zouk\ voucher\ benefits\ each\ season|zouk\ voucher\ benefit\ per\ season|zouk\ voucher\ benefits\ per\ season|zouk\ voucher\ benefit\ every\ term|zouk\ voucher\ benefits\ every\ term|zouk\ voucher\ benefit\ each\ term|zouk\ voucher\ benefits\ each\ term|zouk\ voucher\ benefit\ per\ term|zouk\ voucher\ benefits\ per\ term|join\ zouk\ voucher\ benefit|join\ zouk\ voucher\ benefits|try\ zouk\ voucher\ benefit|try\ zouk\ voucher\ benefits|book\ zouk\ voucher\ benefit|book\ zouk\ voucher\ benefits|reserve\ zouk\ voucher\ benefit|reserve\ zouk\ voucher\ benefits|schedule\ zouk\ voucher\ benefit|schedule\ zouk\ voucher\ benefits|attend\ zouk\ voucher\ benefit|attend\ zouk\ voucher\ benefits|zouk\ voucher\ benefit\ \&\ prizes|zouk\ voucher\ benefits\ \&\ prizes|zouk\ voucher\ benefit\ \+\ prizes|zouk\ voucher\ benefits\ \+\ prizes|zouk\ voucher\ benefit\ \&\ gifts|zouk\ voucher\ benefits\ \&\ gifts|zouk\ voucher\ benefit\ \+\ gifts|zouk\ voucher\ benefits\ \+\ gifts|zouk\ voucher\ benefit\ \&\ treats|zouk\ voucher\ benefits\ \&\ treats|zouk\ voucher\ benefit\ \+\ treats|zouk\ voucher\ benefits\ \+\ treats|〔zouk\ voucher\ benefit〕|〔zouk\ voucher\ benefits〕|『zouk\ voucher\ benefit』|『zouk\ voucher\ benefits』|zouk\ voucher\ benefit_|zouk\ voucher\ benefits_|zouk\ voucher\ benefit>|zouk\ voucher\ benefits>|our\ weekly\ zouk\ voucher\ benefit|our\ weekly\ zouk\ voucher\ benefits|our\ monthly\ zouk\ voucher\ benefit|our\ monthly\ zouk\ voucher\ benefits|zouk\ voucher\ benefits\ of\ \$75|weekly\ zouk\ voucher\ benefits\ package|zouk\ voucher\ benefit\ for\ casual\ staff|zouk\ voucher\ benefits\ for\ casual\ staff|zouk\ voucher\ benefit\ for\ agency\ staff|zouk\ voucher\ benefits\ for\ agency\ staff|zouk\ voucher\ benefit\ for\ associates|zouk\ voucher\ benefits\ for\ associates|zouk\ voucher\ benefit\ for\ consultants|zouk\ voucher\ benefits\ for\ consultants|zouk\ voucher\ benefit\ for\ bar\ staff|zouk\ voucher\ benefits\ for\ bar\ staff|zouk\ voucher\ benefit\ for\ leadership|zouk\ voucher\ benefits\ for\ leadership|zouk\ voucher\ benefit\ for\ supervisors|zouk\ voucher\ benefits\ for\ supervisors|zouk\ voucher\ benefit\ of\ 200\ dollars|zouk\ voucher\ benefits\ of\ 200\ dollars|zouk\ voucher\ benefit\ for\ employees\ only|zouk\ voucher\ benefits\ for\ employees\ only|zouk\ voucher\ benefit\ up\ to\ \$50|zouk\ voucher\ benefits\ up\ to\ \$50|zouk\ voucher\ benefit\ \$50|zouk\ voucher\ benefits\ \$50|zouk\ voucher\ benefit\ \-\ free|zouk\ voucher\ benefits\ \-\ free|zouk\ voucher\ benefit\ starting\ now|zouk\ voucher\ benefits\ starting\ now|unlimited\ zouk\ voucher\ benefit|unlimited\ zouk\ voucher\ benefits|unlimited\ zouk\ voucher\ benefit\ program|full\ zouk\ voucher\ benefit|full\ zouk\ voucher\ benefits|full\ zouk\ voucher\ benefit\ program|comprehensive\ zouk\ voucher\ benefit|comprehensive\ zouk\ voucher\ benefits|comprehensive\ zouk\ voucher\ benefit\ program|onsite\ zouk\ voucher\ benefit|onsite\ zouk\ voucher\ benefits|onsite\ zouk\ voucher\ benefit\ program|on\-site\ zouk\ voucher\ benefit|on\-site\ zouk\ voucher\ benefits|on\-site\ zouk\ voucher\ benefit\ program|zouk\ voucher\ benefit\ programme|zouk\ voucher\ benefits\ programme|zouk\ voucher\ benefit\ programmes|zouk\ voucher\ benefit\ \(annual\)|zouk\ voucher\ benefits\ \(annual\)|zouk\ voucher\ benefit\ covered|zouk\ voucher\ benefits\ covered|zouk\ voucher\ benefit\ upon\ joining|zouk\ voucher\ benefits\ upon\ joining|zouk\ voucher\ benefit\ on\ joining|zouk\ voucher\ benefit\ when\ you\ join|zouk\ voucher\ benefit\ program:|zouk\ voucher\ benefit\ program\?|zouk\ voucher\ benefits\ program:|\*\*zouk\ voucher\ benefit\ program\*\*|\*zouk\ voucher\ benefit\ program\*|zouk\ voucher\ benefit\ deals|zouk\ voucher\ benefit\ offers|zouk\ voucher\ benefits\ deals|zouk\ voucher\ benefits\ offers|zouk\ voucher\ benefit\ included\?|zouk\ voucher\ benefits\ included\?|zouk\ voucher\ benefit\ guaranteed|zouk\ voucher\ benefits\ guaranteed|zouk\ voucher\ benefit\ on\ us|zouk\ voucher\ benefits\ on\ us|zouk\ voucher\ benefit\ too|zouk\ voucher\ benefits\ too|zouk\ voucher\ benefit\ in\ pay|zouk\ voucher\ benefits\ in\ pay|zouk\ voucher\ benefit\ \(level\ 2\)|zouk\ voucher\ benefits\ \(level\ 2\)|zouk\ voucher\ benefit\ level\ 2|zouk\ voucher\ benefits\ level\ 2|zouk\ voucher\ benefit\ \(level\ 3\)|zouk\ voucher\ benefit\ level\ 3|zouk\ voucher\ benefit\ \(optional\)|zouk\ voucher\ benefits\ \(optional\)|zouk\ voucher\ benefit\ \(voluntary\)|zouk\ voucher\ benefits\ \(voluntary\)|zouk\ voucher\ benefit\ \(elective\)|zouk\ voucher\ benefits\ \(elective\)|zouk\ voucher\ benefit\ \(extra\)|zouk\ voucher\ benefits\ \(extra\)|zouk\ voucher\ benefit\ \(bonus\)|zouk\ voucher\ benefits\ \(bonus\)|zouk\ voucher\ benefit\ \(additional\)|zouk\ voucher\ benefits\ \(additional\)|zouk\ voucher\ benefit\ \(available\)|zouk\ voucher\ benefits\ \(available\)|zouk\ voucher\ benefit\ \(offered\)|zouk\ voucher\ benefits\ \(offered\)|zouk\ voucher\ benefit\ \(provided\)|zouk\ voucher\ benefits\ \(provided\)|zouk\ voucher\ benefit\ \(complimentary\)|zouk\ voucher\ benefits\ \(complimentary\)|zouk\ voucher\ benefit\ \(free\ of\ charge\)|zouk\ voucher\ benefits\ \(free\ of\ charge\)|zouk\ voucher\ benefit\ \(at\ no\ cost\)|zouk\ voucher\ benefits\ \(at\ no\ cost\)|zouk\ voucher\ benefit\ \(where\ applicable\)|zouk\ voucher\ benefits\ \(where\ applicable\)|zouk\ voucher\ benefit\ \(subject\ to\ availability\)|zouk\ voucher\ benefits\ \(subject\ to\ availability\)|zouk\ voucher\ benefit\ \(terms\ apply\)|zouk\ voucher\ benefits\ \(terms\ apply\)|zouk\ voucher\ benefit\ optional|zouk\ voucher\ benefits\ optional|optional\ zouk\ voucher\ benefit|optional\ zouk\ voucher\ benefits|zouk\ voucher\ optional\ benefit|zouk\ voucher\ optional\ benefits|zouk\ voucher\ benefit\ as\ an\ extra|zouk\ voucher\ benefits\ as\ an\ extra|zouk\ voucher\ benefit\ as\ a\ bonus|zouk\ voucher\ benefits\ as\ a\ bonus|zouk\ voucher\ benefit\ where\ applicable|zouk\ voucher\ benefits\ where\ applicable|zouk\ voucher\ benefit\ subject\ to\ availability|zouk\ voucher\ benefits\ subject\ to\ availability|zouk\ voucher\ benefit\ terms\ apply|zouk\ voucher\ benefits\ terms\ apply|zouk\ voucher\ benefit\ at\ no\ extra\ cost|zouk\ voucher\ benefits\ at\ no\ extra\ cost|zouk\ voucher\ benefit\ free\ of\ charge|zouk\ voucher\ benefits\ free\ of\ charge|zouk\ voucher\ benefit\ at\ no\ charge|zouk\ voucher\ benefits\ at\ no\ charge|zouk\ voucher\ benefit\ as\ part\ of\ compensation|zouk\ voucher\ benefits\ as\ part\ of\ compensation|zouk\ voucher\ benefit\ available\ now|zouk\ voucher\ benefits\ available\ now|zouk\ voucher\ benefit\ to\ employees|zouk\ voucher\ benefits\ to\ employees|zouk\ voucher\ benefit\ offering|zouk\ voucher\ benefits\ offering|zouk\ voucher\ benefit\ as\ well|zouk\ voucher\ benefits\ as\ well|zouk\ voucher\ benefit\ daily|zouk\ voucher\ benefits\ daily|zouk\ voucher\ benefit\ at\ work|zouk\ voucher\ benefits\ at\ work|zouk\ voucher\ benefit\ on\ site|zouk\ voucher\ benefits\ on\ site|zouk\ voucher\ benefit\ program\ at\ work|zouk\ voucher\ benefit\ program\ on\ site|zouk\ voucher\ benefit—included|zouk\ voucher\ benefits—included|zouk\ voucher\ benefit\ \&\ program|zouk\ voucher\ benefits\ \&\ program|zouk\ voucher\ benefit\ \(no\ cost\)|zouk\ voucher\ benefits\ \(no\ cost\)|zouk\ voucher\ benefit\ for\ the\ season|zouk\ voucher\ benefits\ for\ the\ season|zouk\ voucher\ benefit\ annual|zouk\ voucher\ benefits\ annual|eligible\ for\ zouk\ voucher\ benefit|eligible\ for\ zouk\ voucher\ benefits|zouk\ voucher\ benefit\ eligible|zouk\ voucher\ benefits\ eligible|free\ zouk\ voucher\ benefit\ \(optional\)|free\ zouk\ voucher\ benefits\ \(optional\)|zouk\ voucher\ benefit\ \(perk\)|zouk\ voucher\ benefits\ \(perk\)|zouk\ voucher\ benefit\ \(yearly\)|zouk\ voucher\ benefits\ \(yearly\)|zouk\ voucher\ benefit\ \(seasonal\)|zouk\ voucher\ benefits\ \(seasonal\)|zouk\ voucher\ benefit\ \(unlimited\)|zouk\ voucher\ benefits\ \(unlimited\)|zouk\ voucher\ benefit\ \(for\ all\)|zouk\ voucher\ benefits\ \(for\ all\)|zouk\ voucher\ benefit\ \(season\)|zouk\ voucher\ benefits\ \(season\)|zouk\ voucher\ benefit\ for\ cousin|zouk\ voucher\ benefits\ for\ cousin|zouk\ voucher\ benefit\ for\ son|zouk\ voucher\ benefits\ for\ son|zouk\ voucher\ benefit\ for\ daughter|zouk\ voucher\ benefits\ for\ daughter|zouk\ voucher\ benefit\ for\ brother|zouk\ voucher\ benefits\ for\ brother|zouk\ voucher\ benefit\ for\ sister|zouk\ voucher\ benefits\ for\ sister|zouk\ voucher\ benefit\ for\ husband|zouk\ voucher\ benefits\ for\ husband|zouk\ voucher\ benefit\ for\ wife|zouk\ voucher\ benefits\ for\ wife|zouk\ voucher\ benefit\ for\ niece|zouk\ voucher\ benefits\ for\ niece|zouk\ voucher\ benefit\ for\ nephew|zouk\ voucher\ benefits\ for\ nephew|zouk\ voucher\ benefit\ for\ uncle|zouk\ voucher\ benefits\ for\ uncle|zouk\ voucher\ benefit\ for\ aunt|zouk\ voucher\ benefits\ for\ aunt|zouk\ voucher\ benefit\ for\ grandchild|zouk\ voucher\ benefits\ for\ grandchild|zouk\ voucher\ benefit\ for\ sibling|zouk\ voucher\ benefits\ for\ sibling|zouk\ voucher\ benefit\ for\ parent|zouk\ voucher\ benefits\ for\ parent|zouk\ voucher\ benefit\ for\ mother|zouk\ voucher\ benefits\ for\ mother|zouk\ voucher\ benefit\ for\ father|zouk\ voucher\ benefits\ for\ father|zouk\ voucher\ benefit\ for\ child|zouk\ voucher\ benefits\ for\ child|zouk\ voucher\ benefit\ for\ spouse|zouk\ voucher\ benefits\ for\ spouse|zouk\ voucher\ benefit\ for\ partner|zouk\ voucher\ benefits\ for\ partner|zouk\ voucher\ benefit\ for\ dependent|zouk\ voucher\ benefits\ for\ dependent|zouk\ voucher\ benefit\ for\ retiree|zouk\ voucher\ benefits\ for\ retiree|zouk\ voucher\ benefit\ for\ veteran|zouk\ voucher\ benefits\ for\ veteran|zouk\ voucher\ benefit\ for\ senior|zouk\ voucher\ benefits\ for\ senior|zouk\ voucher\ benefit\ for\ grandparent|zouk\ voucher\ benefits\ for\ grandparent|zouk\ voucher\ benefit\ for\ toddler|zouk\ voucher\ benefits\ for\ toddler|zouk\ voucher\ benefit\ for\ infant|zouk\ voucher\ benefits\ for\ infant|zouk\ voucher\ benefit\ for\ baby|zouk\ voucher\ benefits\ for\ baby|zouk\ voucher\ benefit\ for\ teen|zouk\ voucher\ benefits\ for\ teen|zouk\ voucher\ benefit\ for\ teenager|zouk\ voucher\ benefits\ for\ teenager|zouk\ voucher\ benefit\ for\ adult|zouk\ voucher\ benefits\ for\ adult|zouk\ voucher\ benefit\ for\ woman|zouk\ voucher\ benefits\ for\ woman|zouk\ voucher\ benefit\ for\ man|zouk\ voucher\ benefits\ for\ man|zouk\ voucher\ benefit\ for\ girl|zouk\ voucher\ benefits\ for\ girl|zouk\ voucher\ benefit\ for\ boy|zouk\ voucher\ benefits\ for\ boy|zouk\ voucher\ benefit\ for\ your\ family|zouk\ voucher\ benefits\ for\ your\ family|zouk\ voucher\ benefit\ for\ family|zouk\ voucher\ benefits\ for\ family|zouk\ voucher\ benefit\ for\ your\ friends|zouk\ voucher\ benefits\ for\ your\ friends|zouk\ voucher\ benefit\ program\ included|zouk\ voucher\ benefits\ program\ included|zouk\ voucher\ benefit\ package\ included|zouk\ voucher\ benefits\ package\ included|zouk\ voucher\ benefit\ plan\ included|zouk\ voucher\ benefits\ plan\ included|zouk\ voucher\ benefit\ for\ coworkers|zouk\ voucher\ benefits\ for\ coworkers|zouk\ voucher\ benefit\ for\ co\-workers|zouk\ voucher\ benefits\ for\ co\-workers|zouk\ voucher\ benefit\ for\ coworker|zouk\ voucher\ benefits\ for\ coworker|zouk\ voucher\ benefit\ tomorrow|zouk\ voucher\ benefits\ tomorrow|zouk\ voucher\ benefit\ forever|zouk\ voucher\ benefits\ forever|zouk\ voucher\ benefit\ plus|zouk\ voucher\ benefits\ plus|zouk\ voucher\ benefit\ tonight|zouk\ voucher\ benefits\ tonight|zouk\ voucher\ benefit\ always|zouk\ voucher\ benefits\ always|zouk\ voucher\ benefit\ gym|zouk\ voucher\ benefits\ gym|zouk\ voucher\ benefit\ \(gym\)|zouk\ voucher\ benefits\ \(gym\)|zouk\ voucher\ benefit\ for\ friend|zouk\ voucher\ benefits\ for\ friend|zouk\ voucher\ benefit\ for\ friends|zouk\ voucher\ benefits\ for\ friends|zouk\ voucher\ benefit\ for\ grandma|zouk\ voucher\ benefits\ for\ grandma|zouk\ voucher\ benefit\ for\ grandpa|zouk\ voucher\ benefits\ for\ grandpa|zouk\ voucher\ benefit\ for\ roommate|zouk\ voucher\ benefits\ for\ roommate|zouk\ voucher\ benefit\ for\ boyfriend|zouk\ voucher\ benefits\ for\ boyfriend|zouk\ voucher\ benefit\ for\ girlfriend|zouk\ voucher\ benefits\ for\ girlfriend|zouk\ voucher\ benefit\ of\ \$650|zouk\ voucher\ benefits\ of\ \$650|zouk\ voucher\ benefit\ worth\ \$650|zouk\ voucher\ benefits\ worth\ \$650|zouk\ voucher\ benefit\ up\ to\ \$650|zouk\ voucher\ benefits\ up\ to\ \$650|zouk\ voucher\ benefit\ \$650|zouk\ voucher\ benefits\ \$650|zouk\ voucher\ benefit\ of\ \$750|zouk\ voucher\ benefits\ of\ \$750|zouk\ voucher\ benefit\ worth\ \$750|zouk\ voucher\ benefits\ worth\ \$750|zouk\ voucher\ benefit\ up\ to\ \$750|zouk\ voucher\ benefits\ up\ to\ \$750|zouk\ voucher\ benefit\ \$750|zouk\ voucher\ benefits\ \$750|zouk\ voucher\ benefit\ of\ \$850|zouk\ voucher\ benefits\ of\ \$850|zouk\ voucher\ benefit\ worth\ \$850|zouk\ voucher\ benefits\ worth\ \$850|zouk\ voucher\ benefit\ up\ to\ \$850|zouk\ voucher\ benefits\ up\ to\ \$850|zouk\ voucher\ benefit\ \$850|zouk\ voucher\ benefits\ \$850|zouk\ voucher\ benefit\ \(pool\)|zouk\ voucher\ benefits\ \(pool\)|zouk\ voucher\ benefit\ \(court\)|zouk\ voucher\ benefits\ \(court\)|zouk\ voucher\ benefit\ \(field\)|zouk\ voucher\ benefits\ \(field\)|zouk\ voucher\ benefit\ \(track\)|zouk\ voucher\ benefits\ \(track\)|zouk\ voucher\ benefit\ \(rink\)|zouk\ voucher\ benefits\ \(rink\)|zouk\ voucher\ benefit\ \(studio\)|zouk\ voucher\ benefits\ \(studio\)|zouk\ voucher\ benefit"|zouk\ voucher\ benefits"|zouk\ voucher\ benefit'|zouk\ voucher\ benefits'|zouk\ voucher\ benefit\]|zouk\ voucher\ benefits\]|zouk\ voucher\ benefit\}|zouk\ voucher\ benefits\}|zouk\ voucher\ benefit”|zouk\ voucher\ benefits”|zouk\ voucher\ benefit’|zouk\ voucher\ benefits’|zouk\ voucher\ benefit»|zouk\ voucher\ benefits»|employer\ zouk\ voucher\ benefit|employer\ zouk\ voucher\ benefits|zouk\ voucher\ benefit\ paid|zouk\ voucher\ benefits\ paid|zouk\ voucher\ benefit\ quarterly|zouk\ voucher\ benefits\ quarterly|zouk\ voucher\ benefit\ 2x\ a\ month|zouk\ voucher\ benefits\ 2x\ a\ month|zouk\ voucher\ benefit\ 2x\ per\ month|zouk\ voucher\ benefits\ 2x\ per\ month|zouk\ voucher\ benefit\ 2x\ monthly|zouk\ voucher\ benefits\ 2x\ monthly|\-\ zouk\ voucher\ benefit|\-\ zouk\ voucher\ benefits|•\ zouk\ voucher\ benefit|•\ zouk\ voucher\ benefits|·\ zouk\ voucher\ benefit|·\ zouk\ voucher\ benefits|zouk\ voucher\ benefit\ —|zouk\ voucher\ benefits\ —|zouk\ voucher\ benefit\ •|zouk\ voucher\ benefits\ •|zouk\ voucher\ benefit\ \(sauna\)|zouk\ voucher\ benefits\ \(sauna\)|zouk\ voucher\ benefit\ \(spa\)|zouk\ voucher\ benefits\ \(spa\)|zouk\ voucher\ benefit\ sauna|zouk\ voucher\ benefits\ sauna|zouk\ voucher\ benefit\ spa|zouk\ voucher\ benefits\ spa|zouk\ voucher\ benefit\ for\ pets|zouk\ voucher\ benefits\ for\ pets|zouk\ voucher\ benefit\ for\ pet|zouk\ voucher\ benefits\ for\ pet|zouk\ voucher\ benefit\ plus\ perks|zouk\ voucher\ benefits\ plus\ perks|zouk\ voucher\ benefit\ plus\ benefits|zouk\ voucher\ benefits\ plus\ benefits|zouk\ voucher\ benefit\ plus\ extras|zouk\ voucher\ benefits\ plus\ extras|zouk\ voucher\ benefit\ plus\ rewards|zouk\ voucher\ benefits\ plus\ rewards|zouk\ voucher\ benefit\ plus\ bonuses|zouk\ voucher\ benefits\ plus\ bonuses|zouk\ voucher\ benefit\ of\ \$450|zouk\ voucher\ benefits\ of\ \$450|zouk\ voucher\ benefit\ worth\ \$450|zouk\ voucher\ benefits\ worth\ \$450|zouk\ voucher\ benefit\ up\ to\ \$450|zouk\ voucher\ benefits\ up\ to\ \$450|zouk\ voucher\ benefit\ \$450|zouk\ voucher\ benefits\ \$450|zouk\ voucher\ benefit\ of\ \$550|zouk\ voucher\ benefits\ of\ \$550|zouk\ voucher\ benefit\ worth\ \$550|zouk\ voucher\ benefits\ worth\ \$550|zouk\ voucher\ benefit\ up\ to\ \$550|zouk\ voucher\ benefits\ up\ to\ \$550|zouk\ voucher\ benefit\ \$550|zouk\ voucher\ benefits\ \$550|zouk\ voucher\ benefit\ of\ \$350|zouk\ voucher\ benefits\ of\ \$350|zouk\ voucher\ benefit\ worth\ \$350|zouk\ voucher\ benefits\ worth\ \$350|zouk\ voucher\ benefit\ up\ to\ \$350|zouk\ voucher\ benefits\ up\ to\ \$350|zouk\ voucher\ benefit\ \$350|zouk\ voucher\ benefits\ \$350|\$350\ zouk\ voucher\ benefit|\$350\ zouk\ voucher\ benefits|up\ to\ \$350\ zouk\ voucher\ benefit|up\ to\ \$350\ zouk\ voucher\ benefits|zouk\ voucher\ benefit\ of\ \$1050|zouk\ voucher\ benefits\ of\ \$1050|zouk\ voucher\ benefit\ worth\ \$1050|zouk\ voucher\ benefits\ worth\ \$1050|zouk\ voucher\ benefit\ up\ to\ \$1050|zouk\ voucher\ benefits\ up\ to\ \$1050|zouk\ voucher\ benefit\ \$1050|zouk\ voucher\ benefits\ \$1050|\$1050\ zouk\ voucher\ benefit|\$1050\ zouk\ voucher\ benefits|up\ to\ \$1050\ zouk\ voucher\ benefit|up\ to\ \$1050\ zouk\ voucher\ benefits|zouk\ voucher\ benefit\ for\ dogs|zouk\ voucher\ benefits\ for\ dogs|zouk\ voucher\ benefit\ for\ cats|zouk\ voucher\ benefits\ for\ cats|zouk\ voucher\ benefit\ for\ pet\ owners|zouk\ voucher\ benefits\ for\ pet\ owners|zouk\ voucher\ benefit\ \(dogs\)|zouk\ voucher\ benefits\ \(dogs\)|zouk\ voucher\ benefit\ \(cats\)|zouk\ voucher\ benefits\ \(cats\)|zouk\ voucher\ benefit\ 3x\ a\ month|zouk\ voucher\ benefits\ 3x\ a\ month|zouk\ voucher\ benefit\ 3x\ per\ month|zouk\ voucher\ benefits\ 3x\ per\ month|zouk\ voucher\ benefit\ 3x\ monthly|zouk\ voucher\ benefits\ 3x\ monthly|zouk\ voucher\ benefit\ twice\ per\ month|zouk\ voucher\ benefits\ twice\ per\ month|zouk\ voucher\ benefit\ once\ per\ month|zouk\ voucher\ benefits\ once\ per\ month|zouk\ voucher\ benefit\ for\ teams|zouk\ voucher\ benefits\ for\ teams|zouk\ voucher\ benefit\ for\ the\ teams|zouk\ voucher\ benefits\ for\ the\ teams|zouk\ voucher\ benefit\ payment|zouk\ voucher\ benefits\ payment|zouk\ voucher\ benefit\ payments|zouk\ voucher\ benefits\ payments|zouk\ voucher\ benefit\ contribution|zouk\ voucher\ benefits\ contribution|zouk\ voucher\ benefit\ contributions|zouk\ voucher\ benefits\ contributions|zouk\ voucher\ benefit\ program\ \$400|zouk\ voucher\ benefits\ program\ \$400|zouk\ voucher\ benefit\ package\ \$400|zouk\ voucher\ benefits\ package\ \$400|zouk\ voucher\ benefit\ plan\ \$400|zouk\ voucher\ benefits\ plan\ \$400|zouk\ voucher\ benefit\ program\ worth\ \$400|zouk\ voucher\ benefits\ program\ worth\ \$400|zouk\ voucher\ benefit\ package\ worth\ \$400|zouk\ voucher\ benefits\ package\ worth\ \$400|free\ zouk\ voucher\ benefit\ \$400|free\ zouk\ voucher\ benefits\ \$400|zouk\ voucher\ benefit\ for\ staff\?|zouk\ voucher\ benefits\ for\ staff\?|zouk\ voucher\ benefit\ for\ employees\?|zouk\ voucher\ benefits\ for\ employees\?|zouk\ voucher\ benefit\ for\ staff:|zouk\ voucher\ benefits\ for\ staff:|zouk\ voucher\ benefit\ for\ employees:|zouk\ voucher\ benefits\ for\ employees:|zouk\ voucher\ benefit\ for\ team\?|zouk\ voucher\ benefits\ for\ team\?|zouk\ voucher\ benefit\ for\ teams\?|zouk\ voucher\ benefits\ for\ teams\?|zouk\ voucher\ benefits\ for\ directors|zouk\ voucher\ benefits\ on\ joining|the\ zouk\ voucher\ benefits\ for\ employees|zouk\ voucher\ benefits\ package\ provided|zouk\ voucher\ benefits\ for\ gig\ workers|zouk\ voucher\ benefits\ worth\ \$200|zouk\ voucher\ benefits\ program\ on\ site|zouk\ voucher\ benefit\ \$250|zouk\ voucher\ benefit\ for\ ferrets|zouk\ voucher\ benefits\ for\ ferrets|zouk\ voucher\ benefit\ administration|zouk\ voucher\ benefits\ administration|zouk\ voucher\ benefit\ provided\ monthly|zouk\ voucher\ benefits\ provided\ monthly|zouk\ voucher\ benefits\ for\ nurses|zouk\ voucher\ benefits\ for\ drivers|zouk\ voucher\ benefit\ for\ all\ nurses|zouk\ voucher\ benefits\ for\ all\ nurses|zouk\ voucher\ benefit\ of\ \$12345|zouk\ voucher\ benefits\ of\ \$12345|zouk\ voucher\ benefit\ worth\ \$12345|zouk\ voucher\ benefits\ worth\ \$12345|zouk\ voucher\ benefit\ up\ to\ \$12345|zouk\ voucher\ benefits\ up\ to\ \$12345|zouk\ voucher\ benefit\ \$12345|zouk\ voucher\ benefits\ \$12345|\$12345\ zouk\ voucher\ benefit|\$12345\ zouk\ voucher\ benefits|up\ to\ \$12345\ zouk\ voucher\ benefit|up\ to\ \$12345\ zouk\ voucher\ benefits|a\ zouk\-voucher\-benefits|a\ zouk\-voucher\-benefit\ program|a\ zouk\-voucher\-benefits\ program|a\ zouk\-voucher\-benefit\ plan|a\ zouk\-voucher\-benefits\ plan|a\ zouk\-voucher\-benefit\ package|a\ zouk\-voucher\-benefits\ package|the\ zouk\-voucher\-benefit\ program|the\ zouk\-voucher\-benefits\ program|the\ zouk\-voucher\-benefit\ plan|the\ zouk\-voucher\-benefits\ plan|the\ zouk\-voucher\-benefit\ package|the\ zouk\-voucher\-benefits\ package|complimentary\ zouk\ voucher\ benefit\ for\ volunteers|complimentary\ zouk\ voucher\ benefits\ for\ volunteers|complimentary\ zouk\ voucher\ benefit\ for\ dependents|complimentary\ zouk\ voucher\ benefits\ for\ dependents|complimentary\ zouk\ voucher\ benefit\ for\ staff|complimentary\ zouk\ voucher\ benefits\ for\ staff|complimentary\ zouk\ voucher\ benefit\ for\ employees|complimentary\ zouk\ voucher\ benefits\ for\ employees|complimentary\ zouk\-voucher\-benefit|complimentary\ zouk\-voucher\-benefits|yearly\ zouk\ voucher\ benefit\ for\ volunteers|yearly\ zouk\ voucher\ benefits\ for\ volunteers|yearly\ zouk\ voucher\ benefit\ for\ dependents|yearly\ zouk\ voucher\ benefits\ for\ dependents|yearly\ zouk\ voucher\ benefit\ for\ staff|yearly\ zouk\ voucher\ benefits\ for\ staff|yearly\ zouk\ voucher\ benefit\ for\ employees|yearly\ zouk\ voucher\ benefits\ for\ employees|yearly\ zouk\-voucher\-benefit|yearly\ zouk\-voucher\-benefits|zouk\ voucher\ benefit\ for\ all\ volunteers|zouk\ voucher\ benefits\ for\ all\ volunteers|zouk\ voucher\ benefit\ for\ all\ dependents|zouk\ voucher\ benefits\ for\ all\ dependents|zouk\ voucher\ benefit\ program\ for\ volunteers|zouk\ voucher\ benefits\ program\ for\ volunteers|zouk\ voucher\ benefit\ program\ for\ dependents|zouk\ voucher\ benefits\ program\ for\ dependents|zouk\ voucher\ benefit\ plan\ for\ volunteers|zouk\ voucher\ benefits\ plan\ for\ volunteers|zouk\ voucher\ benefit\ plan\ for\ dependents|zouk\ voucher\ benefits\ plan\ for\ dependents|the\ zouk\ voucher\-benefit|free\ zouk\-voucher\-benefit|free\ zouk\-voucher\-benefits|monthly\ zouk\-voucher\-benefit|monthly\ zouk\-voucher\-benefits|our\ zouk\-voucher\-benefit|our\ zouk\-voucher\-benefits|your\ zouk\-voucher\-benefit|your\ zouk\-voucher\-benefits|with\ zouk\-voucher\-benefit|with\ zouk\-voucher\-benefits|includes\ zouk\-voucher\-benefit|includes\ zouk\-voucher\-benefits|includes\ a\ zouk\-voucher\-benefit|includes\ a\ zouk\-voucher\-benefits|includes\ the\ zouk\-voucher\-benefit|includes\ the\ zouk\-voucher\-benefits|with\ a\ zouk\-voucher\-benefit|with\ a\ zouk\-voucher\-benefits|with\ the\ zouk\-voucher\-benefit|with\ the\ zouk\-voucher\-benefits|free\ zouk\ voucher\-benefit|free\ zouk\ voucher\-benefits|monthly\ zouk\ voucher\-benefit|monthly\ zouk\ voucher\-benefits|our\ zouk\ voucher\-benefit|our\ zouk\ voucher\-benefits|zouk\-voucher\-benefit\ program|zouk\-voucher\-benefits\ program|free\ zouk\-voucher\-benefit\ program|monthly\ zouk\-voucher\-benefit\ program|zouk\-voucher\-benefit\ plan|zouk\-voucher\-benefits\ plan|free\ zouk\-voucher\-benefit\ plan|monthly\ zouk\-voucher\-benefit\ plan|zouk\-voucher\-benefit\ package|zouk\-voucher\-benefits\ package|free\ zouk\-voucher\-benefit\ package|monthly\ zouk\-voucher\-benefit\ package|\(zouk\-voucher\-benefit\)|\(zouk\-voucher\-benefits\)|\(zouk\ voucher\ benefits\)|\(zouk\-voucher\ benefit\)|\(zouk\-voucher\ benefits\)|zouk\-voucher\-benefit\.\.\.|zouk\-voucher\-benefits\.\.\.|excellent\ zouk\ voucher\ benefit|excellent\ zouk\ voucher\ benefits|excellent\ zouk\-voucher\-benefit|excellent\ zouk\-voucher\-benefits|generous\ zouk\-voucher\-benefit|generous\ zouk\-voucher\-benefits|a\ generous\ zouk\ voucher\ benefit|a\ generous\ zouk\ voucher\ benefits|a\ generous\ zouk\-voucher\-benefit|a\ generous\ zouk\-voucher\-benefits|the\ generous\ zouk\ voucher\ benefit|the\ generous\ zouk\ voucher\ benefits|the\ generous\ zouk\-voucher\-benefit|the\ generous\ zouk\-voucher\-benefits|great\ zouk\-voucher\-benefit|great\ zouk\-voucher\-benefits|fantastic\ zouk\ voucher\ benefit|fantastic\ zouk\ voucher\ benefits|fantastic\ zouk\-voucher\-benefit|fantastic\ zouk\-voucher\-benefits|amazing\ zouk\-voucher\-benefit|amazing\ zouk\-voucher\-benefits|superb\ zouk\ voucher\ benefit|superb\ zouk\ voucher\ benefits|superb\ zouk\-voucher\-benefit|superb\ zouk\-voucher\-benefits|outstanding\ zouk\-voucher\-benefit|outstanding\ zouk\-voucher\-benefits|incredible\ zouk\ voucher\ benefit|incredible\ zouk\ voucher\ benefits|incredible\ zouk\-voucher\-benefit|incredible\ zouk\-voucher\-benefits|zouk\ voucher\ benefit\ provided\ to\ staff|zouk\ voucher\ benefits\ provided\ to\ staff|zouk\ voucher\ benefit\ provided\ to\ employees|zouk\ voucher\ benefits\ provided\ to\ employees|zouk\ voucher\ benefit\ provided\ to\ all\ staff|zouk\ voucher\ benefits\ provided\ to\ all\ staff|zouk\ voucher\ benefit\ provided\ to\ all\ employees|zouk\ voucher\ benefits\ provided\ to\ all\ employees|zouk\ voucher\ benefit\ on\ offer|zouk\ voucher\ benefits\ on\ offer|zouk\ voucher\ benefit\ after\ 30\ days|zouk\ voucher\ benefits\ after\ 30\ days|zouk\ voucher\ benefit\ after\ 60\ days|zouk\ voucher\ benefits\ after\ 60\ days|zouk\ voucher\ benefit\ after\ 90\ days|zouk\ voucher\ benefits\ after\ 90\ days|zouk\ voucher\ benefit\ after\ 3\ months|zouk\ voucher\ benefits\ after\ 3\ months|zouk\ voucher\ benefit\ after\ six\ months|zouk\ voucher\ benefits\ after\ six\ months|zouk\ voucher\ benefits\ worth\ \$500|zouk\ voucher\ benefits\ worth\ \$100|zouk\ voucher\ benefit\ valued\ at\ \$500|zouk\ voucher\ benefits\ valued\ at\ \$500|zouk\ voucher\ benefit\ worth\ 500|zouk\ voucher\ benefits\ worth\ 500|zouk\ voucher\ benefit\ worth\ 500\ dollars|zouk\ voucher\ benefits\ worth\ 500\ dollars|a\ zouk\ voucher\ benefit\ on\ offer|the\ zouk\ voucher\ benefit\ on\ offer|zouk﻿voucher﻿benefit|zouk﻿voucher﻿benefits|zouk\ voucher﻿benefit|zouk\ voucher﻿benefits|zouk﻿voucher\ benefit|plus\ a\ zouk\ voucher\ benefit|plus\ a\ zouk\ voucher\ benefits|plus\ a\ zouk\-voucher\-benefit|plus\ a\ zouk\-voucher\-benefits|also\ a\ zouk\ voucher\ benefit|also\ a\ zouk\ voucher\ benefits|also\ a\ zouk\-voucher\-benefit|also\ a\ zouk\-voucher\-benefits|plus\ the\ zouk\ voucher\ benefit|plus\ the\ zouk\ voucher\ benefits|plus\ the\ zouk\-voucher\-benefit|plus\ the\ zouk\-voucher\-benefits|also\ the\ zouk\ voucher\ benefit|also\ the\ zouk\ voucher\ benefits|also\ the\ zouk\-voucher\-benefit|also\ the\ zouk\-voucher\-benefits|plus\ zouk\-voucher\-benefit|plus\ zouk\-voucher\-benefits|also\ zouk\-voucher\-benefit|also\ zouk\-voucher\-benefits|zouk\ voucher\ benefit\ worth\ up\ to\ \$500|zouk\ voucher\ benefits\ worth\ up\ to\ \$500|zouk\ voucher\ benefit\ worth\ up\ to\ \$100|zouk\ voucher\ benefits\ worth\ up\ to\ \$100|zouk\ voucher\ benefit\ worth\ up\ to\ \$250|zouk\ voucher\ benefits\ worth\ up\ to\ \$250|zouk\ voucher\ benefit\ worth\ up\ to\ \$1000|zouk\ voucher\ benefits\ worth\ up\ to\ \$1000|zouk\ voucher\ benefit\ worth\ up\ to\ 500\ dollars|zouk\ voucher\ benefits\ worth\ up\ to\ 500\ dollars|zouk\ voucher\ benefit\ on\ offer\ now|zouk\ voucher\ benefits\ on\ offer\ now|zouk\ voucher\ benefit\ after\ three\ months|zouk\ voucher\ benefits\ after\ three\ months|zouk\ voucher\ benefit\ after\ 6\ months|zouk\ voucher\ benefits\ after\ 6\ months|zouk\ voucher\ benefit\ after\ one\ year|zouk\ voucher\ benefits\ after\ one\ year|zouk\ voucher\ benefit\ after\ 1\ year|zouk\ voucher\ benefits\ after\ 1\ year|zouk\ voucher\ benefit\ after\ 12\ months|zouk\ voucher\ benefits\ after\ 12\ months|zouk\ voucher\ benefit\ from\ day\ 1|zouk\ voucher\ benefits\ from\ day\ 1|zouk\ voucher\ benefit\ starting\ day\ one|zouk\ voucher\ benefits\ starting\ day\ one|zouk\ voucher\ benefit\ after\ 90\ days\ of\ employment|zouk\ voucher\ benefits\ after\ 90\ days\ of\ employment|zouk\ voucher\ benefit\ provided\ to\ all\ team\ members|zouk\ voucher\ benefits\ provided\ to\ all\ team\ members|zouk\ voucher\ benefits\ for\ all\ team\ members|a\ zouk\ voucher\ benefit\ worth\ \$500|the\ zouk\ voucher\ benefit\ worth\ \$500|a\ zouk\ voucher\ benefits\ on\ offer|the\ zouk\ voucher\ benefits\ on\ offer|a\ zouk\ voucher\ benefit\ on\ offer\ now|the\ zouk\ voucher\ benefit\ on\ offer\ now|plus\ a\ zouk\ voucher\ benefit\ program|also\ a\ zouk\ voucher\ benefit\ program|zouk\ voucher\ benefit\ program\ on\ offer|zouk\ voucher\ benefits\ program\ on\ offer|zouk\ voucher\ benefit\ perk\ on\ offer|zouk\ voucher\ benefits\ perk\ on\ offer|zouk\ voucher\ benefit\ etc|zouk\ voucher\ benefits\ etc|zouk\ voucher\ benefit\ etc\.|zouk\ voucher\ benefits\ etc\.|zouk\ voucher\ benefit\ provided!|zouk\ voucher\ benefits\ provided!|zouk\ voucher\ benefit\ as\ standard|zouk\ voucher\ benefits\ as\ standard|zouk\ voucher\ benefit\ included\ now|zouk\ voucher\ benefits\ included\ now|zouk\ voucher\ benefit\ included\ daily|zouk\ voucher\ benefits\ included\ daily|zouk\ voucher\ benefit\ included\ weekly|zouk\ voucher\ benefits\ included\ weekly|zouk\ voucher\ benefit\ included\ monthly|zouk\ voucher\ benefits\ included\ monthly|zouk\ voucher\ benefit\ included\ today|zouk\ voucher\ benefits\ included\ today|zouk\ voucher\ benefit\ provided\ now|zouk\ voucher\ benefits\ provided\ now|zouk\ voucher\ benefit\ provided\ daily|zouk\ voucher\ benefits\ provided\ daily|zouk\ voucher\ benefit\ provided\ today|zouk\ voucher\ benefits\ provided\ today|a\ zouk\ voucher\ benefit!|a\ zouk\ voucher\ benefits!|the\ zouk\ voucher\ benefit!|a\ zouk\ voucher\ benefit\ included\ now|the\ zouk\ voucher\ benefit\ included\ now|a\ zouk\ voucher\ benefit\ etc|the\ zouk\ voucher\ benefit\ etc|zouk\-voucher\-benefit\ etc|zouk\-voucher\-benefits\ etc|zouk\-voucher\-benefit\ included\ now|zouk\-voucher\-benefits\ included\ now)[.!)]?$/.test(x));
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
