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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:kubb\ credit\ benefit|kubb\ credit\ benefit\ program|kubb\ credit\ provided\ benefit|kubb\ credit\ allowance\ benefit|kubb\ credit\ stipend\ benefit|kubb\ credit\ coverage\ benefit|kubb\ credit\ perk\ benefit\ program|kubb\ credit\ access\ benefit\ program|kubb\ credit\ benefit\ provided|employee\ kubb\ credit\ benefit|kubb\ credit\ benefit\ program\ provided|kubb\ credit\ benefits|kubb\ credit\ benefit\ included|kubb\ credit\ benefit\ package|includes\ kubb\ credit\ benefit|free\ kubb\ credit\ benefit|kubb\ credit\ benefit\-program|kubb\-credit\ benefit\-program|kubb\ credit\ benefit\ plan|kubb\ credit\ benefit\ offered|kubb\ credit\ benefits\ program|kubb\ credit\-benefit|kubb\-credit\ benefit|kubb\-credit\-benefit|kubb\ credit\-benefit\ program|kubb\ credit\ benefits\ package|employee\ kubb\ credit\ benefits|kubb\ credit\ benefits\ included|kubb\-credit\ benefits|kubb\ credit\ benefits\ plan|kubb\ credit\ benefits\ offered|includes\ kubb\ credit\ benefits|free\ kubb\ credit\ benefits|a\ kubb\ credit\ benefit|the\ kubb\ credit\ benefit|\(kubb\ credit\ benefit\)|kubb\ credit\ benefit\?|kubb\ credit\ benefit:|kubb\ credit\ benefits\ program\ provided|kubb–credit\ benefit|a\ kubb\ credit\ benefits|the\ kubb\ credit\ benefits|free\ kubb\ credit\ benefits\ program|includes\ kubb\ credit\ benefit\ program|free\ kubb\ credit\ benefit\ program|kubb\ credit\ benefit\ available|kubb\ credit\ benefits\ available|employee\ kubb\ credit\ benefits\ program|our\ kubb\ credit\ benefit|with\ kubb\ credit\ benefit|kubb\ credit–benefit|kubb\ credit\ benefit\ for\ employees|kubb\ credit\ benefits\ for\ employees|kubb\ credit\ benefit\ for\ all\ employees|kubb\ credit\ benefits\ for\ all\ employees|kubb\ credit\ benefit\ for\ staff|kubb\ credit\ benefits\ for\ staff|kubb\ credit\ benefit\ for\ all\ staff|kubb\ credit\ benefits\ for\ all\ staff|kubb—credit\ benefit|kubb\ credit—benefit|kubb—credit\ benefits|kubb\ credit—benefits|kubb–credit\ benefits|kubb\ credit–benefits|kubb\ credit\-benefits|kubb\-credit\-benefits|kubb\ credit\-benefits\ program|kubb\-credit\ benefits\ program|kubb\-credit\ benefit\ program|kubb\-credit\ benefit\ plan|kubb\-credit\ benefits\ plan|kubb\ credit\ benefit\ programs|kubb\ credit\ benefits\ programs|kubb\ credit\ benefits\-program|kubb–credit\ benefit\ program|kubb—credit\ benefit\ program|a\ kubb\ credit\ benefit\ program|the\ kubb\ credit\ benefit\ program|a\ kubb\ credit\ benefits\ program|kubb–credit–benefit|kubb–credit–benefits|kubb—credit—benefit|kubb\ credit\ benefit\ for\ team|kubb\ credit\ benefits\ for\ team|kubb\ credit\ benefit\ for\ the\ team|kubb\ credit\ benefits\ for\ the\ team|including\ kubb\ credit\ benefit|including\ kubb\ credit\ benefits|includes\ a\ kubb\ credit\ benefit|includes\ the\ kubb\ credit\ benefit|including\ a\ kubb\ credit\ benefit|including\ the\ kubb\ credit\ benefit|your\ kubb\ credit\ benefit|kubb\ credit\ benefit\ packages|kubb\ credit\ benefit\ plans|kubb\ credit\ benefits\ packages|kubb\ credit\ benefits\ plans|kubb\ credit\ benefit\ for\ everyone|kubb\ credit\ benefits\ for\ everyone|kubb\ credit\ benefit\ for\ members|kubb\ credit\ benefit\ for\ workers|kubb—credit—benefits|kubb\ credit\ benefit\ for\ team\ members|kubb\ credit\ benefits\ for\ team\ members|kubb\ credit\ benefit\ for\ the\ team\ members|kubb\ credit\ benefit\ for\ all\ team\ members|kubb\ credit\ benefit\ for\ colleagues|kubb\ credit\ benefits\ for\ colleagues|kubb\ credit\ benefit\ for\ teammates|kubb\ credit\ benefits\ for\ teammates|kubb\ credit\ benefits\ for\ workers|kubb\ credit\ benefit\ for\ all\ workers|kubb\ credit\ benefit\ for\ personnel|kubb\ credit\ benefits\ for\ personnel|kubb\ credit\ benefits\ for\ all\ workers|kubb\ credit\ benefit\ for\ all\ colleagues|kubb\ credit\ benefits\ for\ all\ colleagues|kubb\ credit\ benefit\ for\ all\ teammates|kubb\ credit\ benefits\ for\ all\ teammates|kubb\ credit\ benefit\ for\ all\ personnel|kubb\ credit\ benefits\ for\ all\ personnel|kubb\ credit\ benefits\ for\ all\ members|kubb\ credit\ benefit\ for\ all\ members|kubb\ credit\ benefit\ program\ for\ employees|kubb\ credit\ benefits\ program\ for\ employees|kubb\ credit\ benefit\ plan\ for\ staff|kubb\ credit\ benefits\ plan\ for\ staff|kubb\ credit\ benefit\ program\ for\ staff|kubb\ credit\ benefit\ plan\ for\ employees|kubb\ credit\ benefits\ program\ for\ staff|kubb\ credit\ benefits\ plan\ for\ employees|kubb\ credit\ benefit\ for\ our\ staff|kubb\ credit\ benefits\ for\ our\ staff|kubb\ credit\ benefit\ for\ our\ team|kubb\ credit\ benefits\ for\ our\ team|kubb\ credit\ benefit\ for\ our\ employees|employee\ kubb\ credit\ benefit\ program|employee\ kubb\ credit\ benefit\ plan|employees\ kubb\ credit\ benefit\ program|staff\ kubb\ credit\ benefit\ program|monthly\ kubb\ credit\ benefit|monthly\ kubb\ credit\ benefits|monthly\ kubb\ credit\ benefit\ program|monthly\ kubb\ credit\ benefits\ program|monthly\ kubb\ credit\ benefit\ plan|monthly\ kubb\ credit\ benefits\ plan|free\ kubb\ credit\ benefit\ plan|free\ kubb\ credit\ benefits\ plan|kubb\ credit\ benefit\ plan\ provided|kubb\ credit\ benefits\ plan\ provided|kubb\ credit\ benefit\ package\ provided|our\ kubb\ credit\ benefits|kubb\-credit\ benefit\ for\ staff|kubb\-credit\ benefits\ for\ staff|kubb\-credit\ benefit\ for\ employees|kubb\-credit\ benefit\ for\ team|kubb\-credit\ benefit\ for\ all\ employees|kubb\-credit\ benefit\ for\ all\ staff|kubb\ credit\ benefit\ for\ contractors|kubb\ credit\ benefits\ for\ contractors|kubb\ credit\ benefit\ scheme|kubb\ credit\ benefits\ scheme|a\ kubb\-credit\-benefit|a\ kubb\-credit\ benefit|a\ kubb\ credit\-benefit|the\ kubb\-credit\-benefit|the\ kubb\-credit\ benefits|the\ kubb\ credit\-benefits|the\ kubb\-credit\-benefits|kubb\-credit\ benefits\ programs|kubb\-credit\-benefits\ programs|kubb\ credit\-benefits\ programs|annual\ kubb\ credit\ benefit|annual\ kubb\ credit\ benefits|annual\ kubb\ credit\ benefit\ program|annual\ kubb\ credit\ benefit\ plan|kubb\ credit\ benefit\ for\ interns|kubb\ credit\ benefits\ for\ interns|kubb\ credit\ benefit\ program\ for\ interns|generous\ kubb\ credit\ benefit|generous\ kubb\ credit\ benefits|kubb\ credit\ benefit\ for\ you|kubb\ credit\ benefits\ for\ you|with\ a\ kubb\ credit\ benefit|with\ a\ kubb\ credit\ benefits|kubb\ credit\ benefit\ program\ for\ team|kubb\ credit\ benefits\ program\ for\ team|kubb\ credit\ benefit\ plan\ for\ team|kubb\ credit\ benefits\ plan\ for\ team|kubb\ credit\ benefit\ program\ for\ the\ team|kubb\ credit\ benefit\ plan\ for\ the\ team|kubb\ credit\ benefit\ program\ for\ our\ team|kubb\ credit\ benefit\ plan\ for\ our\ team|kubb\ credit\ benefit\ package\ for\ team|kubb\ credit\ benefits\ package\ for\ team|kubb\ credit\ benefit\ programs\ for\ team|kubb\ credit\ benefit\ plans\ for\ team|kubb\ credit\ benefit\ for\ new\ hires|kubb\ credit\ benefits\ for\ new\ hires|kubb\ credit\ benefit\ program\ for\ new\ hires|quarterly\ kubb\ credit\ benefit|quarterly\ kubb\ credit\ benefits|quarterly\ kubb\ credit\ benefit\ program|quarterly\ kubb\ credit\ benefit\ plan|kubb\ credits\ benefit|kubb\ credits\ benefits|kubb\ credit\ benefit\ monthly|kubb\ credit\ benefits\ monthly|wellness\ kubb\ credit\ benefit|kubb\ credit\ benefit\.\.\.|kubb\ credit\ benefit\ program\ for\ all\ employees|kubb\ credit\ benefit\ plan\ for\ all\ staff|kubb\ credit\ benefit\ package\ for\ employees|kubb\ credit\ benefit\ program\ for\ contractors|kubb\ credit\ benefit\ scheme\ for\ employees|kubb\ credit\ benefit\ available\ for\ employees|kubb\ credit\ benefit\ included\ for\ staff|kubb\ credit\ benefit\ stipend|kubb\ credit\ benefit\ of\ \$100|kubb\ credit\ benefits\ program\ for\ all\ employees|kubb\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ kubb\ credit\ benefit|free\ monthly\ kubb\ credit\ benefits|monthly\ free\ kubb\ credit\ benefit|free\ weekly\ kubb\ credit\ benefit|free\ annual\ kubb\ credit\ benefit|free\ quarterly\ kubb\ credit\ benefit|weekly\ kubb\ credit\ benefit|weekly\ kubb\ credit\ benefits|daily\ kubb\ credit\ benefit|daily\ kubb\ credit\ benefits|generous\ kubb\ credit\ benefit\ program|generous\ kubb\ credit\ benefits\ program|generous\ kubb\ credit\ benefit\ plan|generous\ kubb\ credit\ benefit\ package|monthly\ kubb\ credit\ benefit\ package|monthly\ kubb\ credit\ benefits\ package|annual\ kubb\ credit\ benefit\ package|quarterly\ kubb\ credit\ benefit\ package|weekly\ kubb\ credit\ benefit\ package|monthly\ kubb\ credit\ stipend\ benefit|kubb\ credit\ benefit\ entitlement|kubb\ credit\ benefits\ entitlement|kubb\ credit\ benefit\ offer|kubb\ credit\ benefits\ offer|kubb\ credit\ benefit\ perk|kubb\ credit\ benefits\ perk|kubb\ credit\ benefit\ available\ for\ staff|kubb\ credit\ benefit\ \(included\)|kubb\ credit\ benefits\ \(included\)|free\ kubb\ credit\ benefit\ for\ staff|free\ kubb\ credit\ benefits\ for\ staff|free\ kubb\ credit\ benefit\ for\ employees|free\ kubb\ credit\ benefits\ for\ employees|free\ kubb\ credit\ benefit\ for\ team|free\ kubb\ credit\ benefit\ for\ all\ staff|free\ kubb\ credit\ benefit\ for\ our\ staff|free\ kubb\ credit\ benefit\ for\ our\ team|our\ kubb\ credit\ benefit\ program|our\ kubb\ credit\ benefits\ program|our\ kubb\ credit\ benefit\ plan|our\ kubb\ credit\ benefits\ plan|our\ kubb\ credit\ benefit\ package|our\ kubb\ credit\ benefits\ package|your\ kubb\ credit\ benefit\ program|your\ kubb\ credit\ benefit\ plan|kubb\ credit\ benefit\ for\ remote\ staff|kubb\ credit\ benefits\ for\ remote\ staff|kubb\ credit\ benefit\ for\ remote\ employees|kubb\ credit\ benefits\ for\ remote\ employees|kubb\ credit\ benefit\ for\ remote\ team|kubb\ credit\ benefit\ for\ remote\ workers|kubb\ credit\ benefit\ for\ remote\ team\ members|remote\ kubb\ credit\ benefit|remote\ kubb\ credit\ benefits|remote\ kubb\ credit\ benefit\ program|kubb\ credit\ benefit\ for\ hybrid\ staff|kubb\ credit\ benefit\ for\ hybrid\ employees|hybrid\ kubb\ credit\ benefit|kubb\ credit\ benefit\ for\ on\-site\ staff|staff\ kubb\ credit\ benefit|staff\ kubb\ credit\ benefits|kubb\ credit\ benefit\ schemes|kubb\ credit\ benefits\ schemes|kubb\ credit\ benefit\ of\ \$50|kubb\ credit\ benefits\ of\ \$50|kubb\ credit\ benefit\ of\ \$25|kubb\ credit\ benefit\ of\ \$200|monthly\ free\ kubb\ credit\ benefits|free\ monthly\ kubb\ credit\ benefit\ program|with\ kubb\ credit\ benefits|with\ the\ kubb\ credit\ benefit|with\ the\ kubb\ credit\ benefits|our\ kubb\ credit\ benefit\ for\ staff|our\ kubb\ credit\ benefits\ for\ staff|our\ kubb\ credit\ benefit\ for\ employees|our\ kubb\ credit\ benefit\ for\ team|your\ kubb\ credit\ benefit\ for\ staff|kubb\ credit\ benefits\ provided|kubb\ credit\ benefit\ provided\ for\ staff|weekly\ kubb\ credit\ benefit\ program|weekly\ kubb\ credit\ benefits\ program|weekly\ kubb\ credit\ benefit\ plan|daily\ kubb\ credit\ benefit\ program|kubb\ credit\ benefit\ for\ part\-timers|kubb\ credit\ benefits\ for\ part\-timers|kubb\ credit\ benefit\ for\ part\-time\ staff|kubb\ credit\ benefit\ for\ full\-time\ staff|complimentary\ kubb\ credit\ benefit|complimentary\ kubb\ credit\ benefits|kubb\ credit\ benefit\ for\ vendors|kubb\ credit\ benefits\ for\ vendors|kubb\ credit\ benefit\ onsite|kubb\ credit\ benefits\ onsite|kubb\ credit\ benefit\ on\-site|kubb\ credit\ benefit\ for\ seasonal\ staff|kubb\ credit\ benefits\ for\ seasonal\ staff|kubb\ credit\ benefit\ for\ temporary\ staff|kubb\ credit\ benefits\ for\ temporary\ staff|kubb\ credit\ benefit\ for\ contract\ staff|kubb\ credit\ benefits\ for\ contract\ staff|kubb\ credit\ benefits\ for\ on\-site\ staff|kubb\ credit\ benefits\ for\ on\-site\ employees|kubb\ credit\ benefits\ for\ hybrid\ staff|kubb\ credit\ benefits\ for\ hybrid\ employees|kubb\ credit\ benefit\ for\ hybrid\ team|kubb\ credit\ benefits\ for\ hybrid\ team|kubb\ credit\ benefits\ for\ remote\ workers|kubb\ credit\ benefit\ for\ on\-site\ team|kubb\ credit\ benefits\ for\ on\-site\ team|kubb\ credit\ benefit\ for\ on\-site\ workers|kubb\ credit\ benefits\ for\ on\-site\ workers|kubb\ credit\ benefit\ included\ for\ everyone|kubb\ credit\ benefits\ included\ for\ everyone|kubb\ credit\ benefit\ \(free\)|kubb\ credit\ benefits\ \(free\)|kubb\ credit\ benefit\ for\ seasonal\ employees|kubb\ credit\ benefit\ for\ temporary\ employees|seasonal\ kubb\ credit\ benefit|temporary\ kubb\ credit\ benefit|kubb\ credit\ benefit\ for\ seasonal\ workers|kubb\ credit\ benefits\ for\ seasonal\ workers|kubb\ credit\ benefit\ for\ contract\ workers|kubb\ credit\ benefits\ for\ contract\ workers|kubb\ credit\ benefit\ for\ hybrid\ workers|kubb\ credit\ benefits\ for\ hybrid\ workers|kubb\ credit\ benefit\ options|kubb\ credit\ benefits\ options|kubb\ credit\ benefit\ option|kubb\ credit\ benefit\ for\ volunteers|kubb\ credit\ benefits\ for\ volunteers|kubb\ credit\ benefits\?|kubb\ credit\ benefits:|kubb\ credit\ benefits\.|kubb\ credit\ benefits!|kubb\ credit\ benefits\)|kubb\ credit\ benefit\ included\ for\ all|employees\ kubb\ credit\ benefit|employees\ kubb\ credit\ benefits|a\ kubb\ credit\ benefit\ for\ employees|a\ kubb\ credit\ benefit\ for\ staff|the\ kubb\ credit\ benefit\ for\ employees|the\ kubb\ credit\ benefit\ for\ staff|kubb\ credit\ benefit\ for\ the\ whole\ team|kubb\ credit\ benefits\ for\ the\ whole\ team|kubb\ credit\ benefit\ for\ everybody|kubb\ credit\ benefits\ for\ everybody|paid\ kubb\ credit\ benefit|paid\ kubb\ credit\ benefits|kubb\ credit\ benefit\ reimbursement|kubb\ credit\ benefits\ reimbursement|kubb\ credit\ benefit\ for\ new\ staff|kubb\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ kubb\ credit\ benefit|includes\ generous\ kubb\ credit\ benefit|kubb\ credit\ benefit\ for\ new\ employees|kubb\ credit\ benefits\ for\ new\ employees|kubb\ credit\ benefit\ for\ all|kubb\ credit\ benefits\ for\ all|kubb\ credit\ benefit\ for\ the\ staff|kubb\ credit\ benefits\ for\ the\ staff|kubb\ credit\ benefit\ for\ the\ employees|kubb\ credit\ benefits\ for\ the\ employees|kubb\ credit\ benefit\ for\ people|kubb\ credit\ benefits\ for\ people|kubb\ credit\ benefit\ for\ the\ office|kubb\ credit\ benefits\ for\ the\ office|offers\ kubb\ credit\ benefit|offers\ kubb\ credit\ benefits|kubb\ credit\ benefit\ at\ no\ cost|kubb\ credit\ benefits\ at\ no\ cost|kubb\ credit\ benefit\ annually|kubb\ credit\ benefits\ annually|kubb\ credit\ benefit\ yearly|kubb\ credit\ benefits\ yearly|kubb\ credit\ benefit\ for\ staff\ members|kubb\ credit\ benefits\ for\ staff\ members|kubb\ credit\ benefit\ of\ \$75|kubb\ credit\ benefit\ of\ \$150|kubb\ credit\ benefit\ of\ \$1000|yearly\ kubb\ credit\ benefit|yearly\ kubb\ credit\ benefits|we\ offer\ a\ kubb\ credit\ benefit|we\ offer\ kubb\ credit\ benefit|kubb\ credit\ benefit\ applies|kubb\ credit\ benefits\ apply|kubb\ credit\ benefit\ eligibility|kubb\ credit\ benefits\ eligibility|kubb\ credit\ benefit\ for\ freelancers|kubb\ credit\ benefits\ for\ freelancers|kubb\ credit\ benefit\ for\ gig\ workers|kubb\ credit\ benefit\ for\ shift\ workers|kubb\ credit\ benefit\ for\ night\ staff|kubb\ credit\ benefit\ for\ weekend\ staff|kubb\ credit\ benefit\ for\ hourly\ staff|kubb\ credit\ benefit\ for\ managers|kubb\ credit\ benefit\ for\ directors|kubb\ credit\ benefit\ for\ drivers|kubb\ credit\ benefit\ for\ nurses|kubb\ credit\ benefit\ for\ trainees|kubb\ credit\ benefit\ for\ part\-time\ workers|kubb\ credit\ benefits\ for\ part\-time\ workers|kubb\ credit\ benefit\ for\ full\-time\ workers|kubb\ credit\ benefits\ for\ full\-time\ workers|kubb\ credit\ benefit\ for\ our\ contractors|kubb\ credit\ benefits\ for\ our\ contractors|kubb\ credit\ benefit\ of\ \$250|kubb\ credit\ benefit\ of\ \$300|kubb\ credit\ benefit\ worth\ \$100|kubb\ credit\ benefit\ worth\ \$500|kubb\ credit\ benefit\ up\ to\ \$100|kubb\ credit\ benefits\ up\ to\ \$100|kubb\ credit\ benefit\ \(monthly\)|kubb\ credit\ benefits\ \(monthly\)|kubb\ credit\ benefit\ \(remote\)|kubb\ credit\ benefit\ \(for\ employees\)|kubb\ credit\ benefit\ subsidy|kubb\ credit\ benefit\ discount|kubb\ credit\ benefit\ voucher|subsidized\ kubb\ credit\ benefit|subsidized\ kubb\ credit\ benefits|company\ kubb\ credit\ benefit|company\ kubb\ credit\ benefits|kubb\ credit\ benefit\ –\ program|kubb\ credit\ benefit\ –\ included|kubb\ credit\ benefit!!|kubb\ credit\ benefits!!|kubb\ credit\ benefit!\?|kubb\ credit\ benefit\ for\ students|kubb\ credit\ benefits\ for\ students|kubb\ credit\ benefit\ for\ learners|kubb\ credit\ benefits\ for\ learners|kubb\ credit\ benefit\ for\ pupils|kubb\ credit\ benefit\ for\ teachers|kubb\ credit\ benefit\ for\ parents|kubb\ credit\ benefit\ for\ graduates|kubb\ credit\ benefit\ for\ alumni|kubb\ credit\ benefit\ for\ a\ student|student\ kubb\ credit\ benefit|student\ kubb\ credit\ benefits|kubb\ credit\ benefit\ credit|kubb\ credit\ benefits\ credit|kubb\ credit\ benefit\ credits|kubb\ credit\ benefit\ worth\ \$250|kubb\ credit\ benefits\ worth\ \$250|kubb\ credit\ benefit\ worth\ \$50|kubb\ credit\ benefit\ worth\ \$200|kubb\ credit\ benefit\ worth\ \$75|kubb\ credit\ benefit\ worth\ \$150|kubb\ credit\ benefit\ of\ \$500|kubb\ credit\ benefits\ of\ \$500|kubb\ credit\ benefit\ up\ to\ \$250|kubb\ credit\ benefits\ up\ to\ \$250|kubb\ credit\ benefit\ allowance|kubb\ credit\ benefits\ allowance|kubb\ credit\ benefit\ cashback|kubb\ credit\ benefit\ rebate|kubb\ credit\ benefit\ refund|kubb\ credit\ benefit\-programs|kubb\ credit\ benefits\-programs|kubb\ credit\ benefit\-plans|kubb\ credit\ benefit\-packages|kubb\ credit\ benefit–program|kubb\ credit\ benefit–programs|kubb\ credit\ benefit–plan|kubb\ credit\ benefit–plans|kubb\ credit\ benefit–package|kubb\ credit\ benefit–packages|kubb\ credit\ benefits–program|kubb\ credit\ benefits–programs|kubb\ credit\ benefit—program|kubb\ credit\ benefit—programs|kubb\ credit\ benefit—plan|kubb\ credit\ benefit—package|kubb\ credit\ benefit\ \(staff\)|kubb\ credit\ benefits\ \(staff\)|kubb\ credit\ benefit\ \(employees\)|kubb\ credit\ benefit\ \(team\)|kubb\ credit\ benefit\ \(all\ staff\)|kubb\ credit\ benefit\ \(everyone\)|kubb\ credit\ benefit\ \(for\ staff\)|no\ kubb\ credit\ benefit|no\ kubb\ credit\ benefits|kubb\ credit\ benefit\ policy|kubb\ credit\ benefits\ policy|kubb\ credit\ benefit\ policies|kubb\ credit\ benefits–plan|kubb\ credit\ benefits–plans|kubb\ credit\ benefits–package|kubb\ credit\ benefits–packages|kubb\ credit\ benefits—program|kubb\ credit\ benefits—programs|kubb\ credit\ benefits—plan|kubb\ credit\ benefits—plans|kubb\ credit\ benefits—package|kubb\ credit\ benefits—packages|kubb\ credit\ benefit—plans|kubb\ credit\ benefit—packages|kubb\ credit\ benefit\-perk|kubb\ credit\ benefit\-perks|kubb\ credit\ benefits\-perk|kubb\ credit\ benefit\-scheme|kubb\ credit\ benefit\-schemes|kubb\ credit\ benefit\-option|kubb\ credit\ benefit\-options|kubb\ credit\ benefit\-policy|kubb\ credit\ benefit\-policies|kubb\ credit\ benefit\-entitlement|kubb\ credit\ benefit\-reimbursement|kubb\ credit\ benefit\-stipend|kubb\ credit\ benefit\-allowance|a\ kubb\ credit\ benefit\ plan|a\ kubb\ credit\ benefit\ plans|a\ kubb\ credit\ benefit\ package|a\ kubb\ credit\ benefit\ packages|a\ kubb\ credit\ benefits\ plan|a\ kubb\ credit\ benefits\ package|a\ kubb\ credit\ benefit\ perk|a\ kubb\ credit\ benefit\ scheme|a\ kubb\ credit\ benefit\ policy|the\ kubb\ credit\ benefit\ plan|the\ kubb\ credit\ benefit\ package|the\ kubb\ credit\ benefits\ plan|the\ kubb\ credit\ benefits\ package|the\ kubb\ credit\ benefit\ perk|the\ kubb\ credit\ benefit\ scheme|kubb\ credit\ benefit\ today|kubb\ credit\ benefits\ today|kubb\ credit\ benefit\ now|kubb\ credit\ benefits\ now|kubb\ credit\ benefit\ plan\ today|kubb\ credit\ benefit\ program\ today|kubb\ credit\ benefit\ of\ \$400|kubb\ credit\ benefits\ of\ \$400|kubb\ credit\ benefit\ worth\ \$400|kubb\ credit\ benefits\ worth\ \$400|kubb\ credit\ benefit\ up\ to\ \$400|kubb\ credit\ benefits\ up\ to\ \$400|kubb\ credit\ benefit\ of\ \$600|kubb\ credit\ benefits\ of\ \$600|kubb\ credit\ benefit\ worth\ \$600|kubb\ credit\ benefits\ worth\ \$600|kubb\ credit\ benefit\ up\ to\ \$600|kubb\ credit\ benefits\ up\ to\ \$600|kubb\ credit\ benefit\ of\ \$800|kubb\ credit\ benefits\ of\ \$800|kubb\ credit\ benefit\ worth\ \$800|kubb\ credit\ benefits\ worth\ \$800|kubb\ credit\ benefit\ up\ to\ \$800|kubb\ credit\ benefits\ up\ to\ \$800|kubb\ credit\ benefit\ for\ dads|kubb\ credit\ benefits\ for\ dads|kubb\ credit\ benefit\ for\ fathers|kubb\ credit\ benefits\ for\ fathers|kubb\ credit\ benefits\ for\ parents|kubb\ credit\ benefit\ for\ crew|kubb\ credit\ benefits\ for\ crew|kubb\ credit\ benefit\ for\ aides|kubb\ credit\ benefits\ for\ aides|kubb\ credit\ benefit\ for\ temps|kubb\ credit\ benefits\ for\ temps|kubb\ credit\ benefit\ for\ helpers|kubb\ credit\ benefits\ for\ helpers|kubb\ credit\ benefit\ for\ apprentices|kubb\ credit\ benefits\ for\ apprentices|kubb\ credit\ benefit\ for\ applicants|kubb\ credit\ benefits\ for\ applicants|kubb\ credit\ benefit\ for\ candidates|kubb\ credit\ benefits\ for\ candidates|kubb\ credit\ benefit\ for\ executives|kubb\ credit\ benefits\ for\ executives|kubb\ credit\ benefit\ bonus|kubb\ credit\ benefits\ bonus|kubb\ credit\ benefit\ grant|kubb\ credit\ benefits\ grant|kubb\ credit\ benefit\ points|kubb\ credit\ benefits\ points|kubb\ credit\ benefit\ reward|kubb\ credit\ benefits\ reward|kubb\ credit\ benefit\ coverage|kubb\ credit\ benefits\ coverage|kubb\ credit\ benefit\ fund|kubb\ credit\ benefits\ fund|kubb\ credit\ benefit\ support|kubb\ credit\ benefits\ support|additional\ kubb\ credit\ benefit|additional\ kubb\ credit\ benefits|extra\ kubb\ credit\ benefit|extra\ kubb\ credit\ benefits|kubb\ credit\ benefit\ \$400|kubb\ credit\ benefits\ \$400|kubb\ credit\ benefit\ \$600|kubb\ credit\ benefits\ \$600|kubb\ credit\ benefit\ \$800|kubb\ credit\ benefits\ \$800|kubb\ credit\ benefit\ \$900|kubb\ credit\ benefits\ \$900|kubb\ credit\ benefit\ of\ \$900|kubb\ credit\ benefits\ of\ \$900|kubb\ credit\ benefit\ worth\ \$900|kubb\ credit\ benefits\ worth\ \$900|kubb\ credit\ benefit\ up\ to\ \$900|kubb\ credit\ benefits\ up\ to\ \$900|kubb\ credit\ benefit\ for\ moms|kubb\ credit\ benefits\ for\ moms|kubb\ credit\ benefit\ for\ mothers|kubb\ credit\ benefits\ for\ mothers|kubb\ credit\ benefit\ for\ kids|kubb\ credit\ benefits\ for\ kids|kubb\ credit\ benefit\ for\ children|kubb\ credit\ benefits\ for\ children|kubb\ credit\ benefit\ for\ seniors|kubb\ credit\ benefits\ for\ seniors|kubb\ credit\ benefit\ for\ retirees|kubb\ credit\ benefits\ for\ retirees|kubb\ credit\ benefit\ for\ veterans|kubb\ credit\ benefits\ for\ veterans|kubb\ credit\ benefit\ for\ spouses|kubb\ credit\ benefits\ for\ spouses|kubb\ credit\ benefit\ for\ partners|kubb\ credit\ benefits\ for\ partners|kubb\ credit\ benefit\ for\ families|kubb\ credit\ benefits\ for\ families|kubb\ credit\ benefit\ for\ dependents|kubb\ credit\ benefits\ for\ dependents|kubb\ credit\ benefit\ card|kubb\ credit\ benefits\ card|kubb\ credit\ benefit\ pass|kubb\ credit\ benefits\ pass|kubb\ credit\ benefit\ access|kubb\ credit\ benefits\ access|kubb\ credit\ benefit\ entry|kubb\ credit\ benefits\ entry|kubb\ credit\ benefit\ \$1000|kubb\ credit\ benefits\ \$1000|kubb\ credit\ benefit\ worth\ \$1000|kubb\ credit\ benefits\ worth\ \$1000|kubb\ credit\ benefit\ up\ to\ \$1000|kubb\ credit\ benefits\ up\ to\ \$1000|kubb\ credit\ benefit\ \$125|kubb\ credit\ benefits\ \$125|kubb\ credit\ benefit\ \$175|kubb\ credit\ benefits\ \$175|kubb\ credit\ benefit\ for\ grandparents|kubb\ credit\ benefits\ for\ grandparents|kubb\ credit\ benefit\ for\ toddlers|kubb\ credit\ benefits\ for\ toddlers|kubb\ credit\ benefit\ for\ infants|kubb\ credit\ benefits\ for\ infants|kubb\ credit\ benefit\ for\ babies|kubb\ credit\ benefits\ for\ babies|kubb\ credit\ benefit\ for\ teens|kubb\ credit\ benefits\ for\ teens|kubb\ credit\ benefit\ for\ teenagers|kubb\ credit\ benefits\ for\ teenagers|kubb\ credit\ benefit\ for\ adults|kubb\ credit\ benefits\ for\ adults|kubb\ credit\ benefit\ for\ women|kubb\ credit\ benefits\ for\ women|kubb\ credit\ benefit\ for\ men|kubb\ credit\ benefits\ for\ men|kubb\ credit\ benefit\ for\ girls|kubb\ credit\ benefits\ for\ girls|kubb\ credit\ benefit\ for\ boys|kubb\ credit\ benefits\ for\ boys|kubb\ credit\ benefit\ ticket|kubb\ credit\ benefits\ ticket|kubb\ credit\ benefits\ voucher|kubb\ credit\ benefit\ membership|kubb\ credit\ benefits\ membership|kubb\ credit\ benefit\ subscription|kubb\ credit\ benefits\ subscription|kubb\ credit\ benefit\ \$1500|kubb\ credit\ benefits\ \$1500|kubb\ credit\ benefit\ worth\ \$1500|kubb\ credit\ benefits\ worth\ \$1500|kubb\ credit\ benefit\ up\ to\ \$1500|kubb\ credit\ benefits\ up\ to\ \$1500|kubb\ credit\ benefit\ \$225|kubb\ credit\ benefits\ \$225|kubb\ credit\ benefit\ \$275|kubb\ credit\ benefits\ \$275|kubb\ credit\ benefit\ is\ included|kubb\ credit\ benefits\ are\ included|kubb\ credit\ benefit\ is\ provided|kubb\ credit\ benefits\ are\ provided|kubb\ credit\ benefit\ \-\ included|kubb\ credit\ benefits\ \-\ included|kubb\ credit\ benefit\ \-\ provided|kubb\ credit\ benefits\ \-\ provided|a\ monthly\ kubb\ credit\ benefit|a\ monthly\ kubb\ credit\ benefits|the\ monthly\ kubb\ credit\ benefit|kubb\ credit\ benefit\ per\ month|kubb\ credit\ benefits\ per\ month|kubb\ credit\ benefit\ per\ year|kubb\ credit\ benefits\ per\ year|kubb\ credit\ benefit\ \(worth\ \$100\)|kubb\ credit\ benefits\ \(worth\ \$100\)|kubb\ credit\ benefit\ \&\ more|kubb\ credit\ benefits\ \&\ more|kubb\ credit\ benefit\ from\ day\ one|kubb\ credit\ benefits\ from\ day\ one|kubb\ credit\ benefit\ for\ every\ employee|kubb\ credit\ benefits\ for\ every\ employee|kubb\ credit\ benefit\ for\ each\ employee|kubb\ credit\ benefits\ for\ each\ employee|kubb\ credit\ benefit\ for\ every\ worker|kubb\ credit\ benefits\ for\ every\ worker|kubb\ credit\ benefit\ for\ each\ worker|kubb\ credit\ benefits\ for\ each\ worker|kubb\ credit\ benefit\ for\ employee|kubb\ credit\ benefits\ for\ employee|kubb\ credit\ benefit\ for\ worker|kubb\ credit\ benefits\ for\ worker|kubb\ credit\ benefit\ for\ all\ the\ staff|kubb\ credit\ benefits\ for\ all\ the\ staff|kubb\ credit\ benefit\ for\ all\ the\ employees|kubb\ credit\ benefits\ for\ all\ the\ employees|kubb\ credit\ benefit\ perks|kubb\ credit\ benefits\ perks|kubb\ credit\ benefit\ weekly|kubb\ credit\ benefits\ weekly|kubb\ credit\ benefit\ \$700|kubb\ credit\ benefits\ \$700|kubb\ credit\ benefit\ \$500|kubb\ credit\ benefits\ \$500|kubb\ credit\ benefit\ worth\ \$950|kubb\ credit\ benefits\ worth\ \$950|kubb\ credit\ benefit\ worth\ \$700|kubb\ credit\ benefits\ worth\ \$700|kubb\ credit\ benefit\ up\ to\ \$700|kubb\ credit\ benefits\ up\ to\ \$700|kubb\ credit\ benefit\ for\ sons|kubb\ credit\ benefits\ for\ sons|kubb\ credit\ benefit\ for\ daughters|kubb\ credit\ benefits\ for\ daughters|kubb\ credit\ benefit\ for\ siblings|kubb\ credit\ benefits\ for\ siblings|kubb\ credit\ benefit\ for\ brothers|kubb\ credit\ benefits\ for\ brothers|kubb\ credit\ benefit\ for\ sisters|kubb\ credit\ benefits\ for\ sisters|kubb\ credit\ benefit\ for\ husbands|kubb\ credit\ benefits\ for\ husbands|kubb\ credit\ benefit\ for\ wives|kubb\ credit\ benefits\ for\ wives|kubb\ credit\ benefit\ for\ grandchildren|kubb\ credit\ benefits\ for\ grandchildren|kubb\ credit\ benefit\ for\ nieces|kubb\ credit\ benefits\ for\ nieces|kubb\ credit\ benefit\ for\ nephews|kubb\ credit\ benefits\ for\ nephews|kubb\ credit\ benefit\ for\ uncles|kubb\ credit\ benefits\ for\ uncles|kubb\ credit\ benefit\ for\ aunts|kubb\ credit\ benefits\ for\ aunts|kubb\ credit\ benefit\ for\ cousins|kubb\ credit\ benefits\ for\ cousins|kubb\ credit\ benefit\ wallet|kubb\ credit\ benefits\ wallet|kubb\ credit\ benefit\ gift|kubb\ credit\ benefits\ gift|kubb\ credit\ benefit\ coupon|kubb\ credit\ benefits\ coupon|kubb\ credit\ benefit\ deal|kubb\ credit\ benefits\ deal|kubb\ credit\ benefit\ credit\ card|kubb\ credit\ benefits\ credit\ card|kubb\ credit\ benefit\ gift\ card|kubb\ credit\ benefits\ gift\ card|kubb\ credit\ benefit\ \$2000|kubb\ credit\ benefits\ \$2000|kubb\ credit\ benefit\ worth\ \$2000|kubb\ credit\ benefits\ worth\ \$2000|kubb\ credit\ benefit\ up\ to\ \$2000|kubb\ credit\ benefits\ up\ to\ \$2000|kubb\ credit\ benefit\ \$325|kubb\ credit\ benefits\ \$325|kubb\ credit\ benefit\ \$375|kubb\ credit\ benefits\ \$375|kubb\ credit\ benefit…|kubb\ credit\ benefits…|kubb\ credit\ benefit\ …|kubb\ credit\ benefits\ …|kubb\ credit\ benefit\-|kubb\ credit\ benefits\-|kubb\ credit\ benefit\ \-|kubb\ credit\ benefits\ \-|kubb\ credit\ benefit–|kubb\ credit\ benefits–|kubb\ credit\ benefit—|kubb\ credit\ benefits—|kubb\ credit\ benefit\ wallet\ for\ employees|kubb\ credit\ benefits\ wallet\ for\ employees|kubb\ credit\ benefit\ wallet\ for\ staff|kubb\ credit\ benefits\ wallet\ for\ staff|kubb\ credit\ benefit\ for\ in\-laws|kubb\ credit\ benefits\ for\ in\-laws|kubb\ credit\ benefit\ for\ stepchildren|kubb\ credit\ benefits\ for\ stepchildren|kubb\ credit\ benefit\ for\ stepkids|kubb\ credit\ benefits\ for\ stepkids|kubb\ credit\ benefit\ for\ foster\ children|kubb\ credit\ benefits\ for\ foster\ children|kubb\ credit\ benefit\ for\ adopted\ children|kubb\ credit\ benefits\ for\ adopted\ children|kubb\ credit\ benefit\ for\ godchildren|kubb\ credit\ benefits\ for\ godchildren|kubb\ credit\ benefit\ for\ grandsons|kubb\ credit\ benefits\ for\ grandsons|kubb\ credit\ benefit\ for\ granddaughters|kubb\ credit\ benefits\ for\ granddaughters|kubb\ credit\ benefit\ for\ great\-grandchildren|kubb\ credit\ benefits\ for\ great\-grandchildren|kubb\ credit\ benefit\ for\ parents\-in\-law|kubb\ credit\ benefits\ for\ parents\-in\-law|kubb\ credit\ benefit\ for\ mothers\-in\-law|kubb\ credit\ benefits\ for\ mothers\-in\-law|kubb\ credit\ benefit\ for\ fathers\-in\-law|kubb\ credit\ benefits\ for\ fathers\-in\-law|kubb\ credit\ benefit\ for\ sisters\-in\-law|kubb\ credit\ benefits\ for\ sisters\-in\-law|kubb\ credit\ benefit\ for\ brothers\-in\-law|kubb\ credit\ benefits\ for\ brothers\-in\-law|kubb\ credit\ benefit\ check|kubb\ credit\ benefits\ check|kubb\ credit\ benefit\ payout|kubb\ credit\ benefits\ payout|kubb\ credit\ benefit\ app|kubb\ credit\ benefits\ app|kubb\ credit\ benefit\ portal|kubb\ credit\ benefits\ portal|kubb\ credit\ benefit\ account|kubb\ credit\ benefits\ account|kubb\ credit\ benefit\ balance|kubb\ credit\ benefits\ balance|kubb\ credit\ benefit\ \$2500|kubb\ credit\ benefits\ \$2500|kubb\ credit\ benefit\ worth\ \$2500|kubb\ credit\ benefits\ worth\ \$2500|kubb\ credit\ benefit\ up\ to\ \$2500|kubb\ credit\ benefits\ up\ to\ \$2500|kubb\ credit\ benefit\ \$100|kubb\ credit\ benefits\ \$100|kubb\ credit\ benefit\ \$425|kubb\ credit\ benefits\ \$425|kubb\ credit\ benefit\ \$475|kubb\ credit\ benefits\ \$475|kubb\ credit\ benefit\ each\ month|kubb\ credit\ benefits\ each\ month|kubb\ credit\ benefit\ every\ month|kubb\ credit\ benefits\ every\ month|kubb\ credit\ benefit\ each\ year|kubb\ credit\ benefits\ each\ year|kubb\ credit\ benefit\ every\ year|kubb\ credit\ benefits\ every\ year|kubb\ credit\ benefit\ each\ week|kubb\ credit\ benefits\ each\ week|kubb\ credit\ benefit\ every\ week|kubb\ credit\ benefits\ every\ week|kubb\ credit\ benefit\ each\ day|kubb\ credit\ benefits\ each\ day|kubb\ credit\ benefit\ every\ day|kubb\ credit\ benefits\ every\ day|kubb\ credit\ benefit\ per\ week|kubb\ credit\ benefits\ per\ week|kubb\ credit\ benefit\ per\ day|kubb\ credit\ benefits\ per\ day|kubb\ credit\ benefit;|kubb\ credit\ benefits;|kubb\ credit\ benefit,|kubb\ credit\ benefits,|kubb\ credit\ benefit\ check\ for\ employees|kubb\ credit\ benefits\ check\ for\ employees|kubb\ credit\ benefit\ account\ for\ staff|kubb\ credit\ benefits\ account\ for\ staff|free\ kubb\ credit\ benefits\ for\ all\ staff|free\ kubb\ credit\ benefit\ for\ all\ employees|free\ kubb\ credit\ benefits\ for\ all\ employees|free\ kubb\ credit\ benefits\ for\ team|free\ kubb\ credit\ benefit\ for\ volunteers|free\ kubb\ credit\ benefits\ for\ volunteers|free\ kubb\ credit\ benefit\ for\ workers|free\ kubb\ credit\ benefits\ for\ workers|free\ kubb\ credit\ benefit\ for\ everyone|free\ kubb\ credit\ benefits\ for\ everyone|free\ kubb\ credit\ benefit\ for\ team\ members|free\ kubb\ credit\ benefits\ for\ team\ members|free\ kubb\ credit\ benefit\ for\ colleagues|free\ kubb\ credit\ benefits\ for\ colleagues|includes\ kubb\ credit\ benefit\ for\ staff|includes\ kubb\ credit\ benefits\ for\ staff|includes\ kubb\ credit\ benefit\ for\ employees|includes\ kubb\ credit\ benefits\ for\ employees|includes\ kubb\ credit\ benefit\ for\ all\ staff|includes\ kubb\ credit\ benefits\ for\ all\ staff|includes\ kubb\ credit\ benefit\ for\ all\ employees|includes\ kubb\ credit\ benefits\ for\ all\ employees|includes\ kubb\ credit\ benefit\ for\ team|includes\ kubb\ credit\ benefits\ for\ team|includes\ kubb\ credit\ benefit\ for\ volunteers|includes\ kubb\ credit\ benefits\ for\ volunteers|includes\ kubb\ credit\ benefit\ for\ workers|includes\ kubb\ credit\ benefits\ for\ workers|includes\ kubb\ credit\ benefit\ for\ everyone|includes\ kubb\ credit\ benefits\ for\ everyone|includes\ kubb\ credit\ benefit\ for\ team\ members|includes\ kubb\ credit\ benefits\ for\ team\ members|includes\ kubb\ credit\ benefit\ for\ colleagues|includes\ kubb\ credit\ benefits\ for\ colleagues|with\ kubb\ credit\ benefit\ for\ staff|with\ kubb\ credit\ benefits\ for\ staff|with\ kubb\ credit\ benefit\ for\ employees|with\ kubb\ credit\ benefits\ for\ employees|with\ kubb\ credit\ benefit\ for\ all\ staff|with\ kubb\ credit\ benefits\ for\ all\ staff|with\ kubb\ credit\ benefit\ for\ all\ employees|with\ kubb\ credit\ benefits\ for\ all\ employees|with\ kubb\ credit\ benefit\ for\ team|with\ kubb\ credit\ benefits\ for\ team|with\ kubb\ credit\ benefit\ for\ volunteers|with\ kubb\ credit\ benefits\ for\ volunteers|with\ kubb\ credit\ benefit\ for\ workers|with\ kubb\ credit\ benefits\ for\ workers|with\ kubb\ credit\ benefit\ for\ everyone|with\ kubb\ credit\ benefits\ for\ everyone|with\ kubb\ credit\ benefit\ for\ team\ members|with\ kubb\ credit\ benefits\ for\ team\ members|with\ kubb\ credit\ benefit\ for\ colleagues|with\ kubb\ credit\ benefits\ for\ colleagues|our\ kubb\ credit\ benefits\ for\ employees|our\ kubb\ credit\ benefit\ for\ all\ staff|our\ kubb\ credit\ benefits\ for\ all\ staff|our\ kubb\ credit\ benefit\ for\ all\ employees|our\ kubb\ credit\ benefits\ for\ all\ employees|our\ kubb\ credit\ benefits\ for\ team|our\ kubb\ credit\ benefit\ for\ volunteers|our\ kubb\ credit\ benefits\ for\ volunteers|our\ kubb\ credit\ benefit\ for\ workers|our\ kubb\ credit\ benefits\ for\ workers|our\ kubb\ credit\ benefit\ for\ everyone|our\ kubb\ credit\ benefits\ for\ everyone|our\ kubb\ credit\ benefit\ for\ team\ members|our\ kubb\ credit\ benefits\ for\ team\ members|our\ kubb\ credit\ benefit\ for\ colleagues|our\ kubb\ credit\ benefits\ for\ colleagues|your\ kubb\ credit\ benefits\ for\ staff|your\ kubb\ credit\ benefit\ for\ employees|your\ kubb\ credit\ benefits\ for\ employees|your\ kubb\ credit\ benefit\ for\ all\ staff|your\ kubb\ credit\ benefits\ for\ all\ staff|your\ kubb\ credit\ benefit\ for\ all\ employees|your\ kubb\ credit\ benefits\ for\ all\ employees|your\ kubb\ credit\ benefit\ for\ team|your\ kubb\ credit\ benefits\ for\ team|your\ kubb\ credit\ benefit\ for\ volunteers|your\ kubb\ credit\ benefits\ for\ volunteers|your\ kubb\ credit\ benefit\ for\ workers|your\ kubb\ credit\ benefits\ for\ workers|your\ kubb\ credit\ benefit\ for\ everyone|your\ kubb\ credit\ benefits\ for\ everyone|your\ kubb\ credit\ benefit\ for\ team\ members|your\ kubb\ credit\ benefits\ for\ team\ members|your\ kubb\ credit\ benefit\ for\ colleagues|your\ kubb\ credit\ benefits\ for\ colleagues|kubb\ credit\ benefit\ for\ widows|kubb\ credit\ benefits\ for\ widows|kubb\ credit\ benefit\ for\ widowers|kubb\ credit\ benefits\ for\ widowers|kubb\ credit\ benefit\ for\ orphans|kubb\ credit\ benefits\ for\ orphans|kubb\ credit\ benefit\ for\ foster\ parents|kubb\ credit\ benefits\ for\ foster\ parents|kubb\ credit\ benefit\ for\ single\ parents|kubb\ credit\ benefits\ for\ single\ parents|kubb\ credit\ benefit\ for\ new\ parents|kubb\ credit\ benefits\ for\ new\ parents|kubb\ credit\ benefit\ for\ expecting\ mothers|kubb\ credit\ benefits\ for\ expecting\ mothers|kubb\ credit\ benefit\ for\ pregnant\ women|kubb\ credit\ benefits\ for\ pregnant\ women|kubb\ credit\ benefit\ helpline|kubb\ credit\ benefits\ helpline|kubb\ credit\ benefit\ hotline|kubb\ credit\ benefits\ hotline|kubb\ credit\ benefit\ center|kubb\ credit\ benefits\ center|kubb\ credit\ benefit\ centre|kubb\ credit\ benefits\ centre|kubb\ credit\ benefit\ office|kubb\ credit\ benefits\ office|kubb\ credit\ benefit\ desk|kubb\ credit\ benefits\ desk|kubb\ credit\ benefit\ line|kubb\ credit\ benefits\ line|kubb\ credit\ benefit\ \$3000|kubb\ credit\ benefits\ \$3000|kubb\ credit\ benefit\ worth\ \$3000|kubb\ credit\ benefits\ worth\ \$3000|kubb\ credit\ benefit\ up\ to\ \$3000|kubb\ credit\ benefits\ up\ to\ \$3000|kubb\ credit\ benefit\ \$525|kubb\ credit\ benefits\ \$525|kubb\ credit\ benefit\ \$575|kubb\ credit\ benefits\ \$575|kubb\ credit\ benefit\ twice\ a\ month|kubb\ credit\ benefits\ twice\ a\ month|kubb\ credit\ benefit\ twice\ a\ year|kubb\ credit\ benefits\ twice\ a\ year|kubb\ credit\ benefit\ once\ a\ month|kubb\ credit\ benefits\ once\ a\ month|kubb\ credit\ benefit\ once\ a\ year|kubb\ credit\ benefits\ once\ a\ year|kubb\ credit\ benefit\.\.|kubb\ credit\ benefits\.\.|free\ kubb\-credit\ benefit|free\ kubb\-credit\ benefits|includes\ kubb\-credit\ benefit|includes\ kubb\-credit\ benefits|with\ kubb\-credit\ benefit|with\ kubb\-credit\ benefits|our\ kubb\-credit\ benefit|our\ kubb\-credit\ benefits|your\ kubb\-credit\ benefit|your\ kubb\-credit\ benefits|a\ kubb\-credit\ benefits|the\ kubb\-credit\ benefit|monthly\ kubb\-credit\ benefit|monthly\ kubb\-credit\ benefits|annual\ kubb\-credit\ benefit|annual\ kubb\-credit\ benefits|generous\ kubb\-credit\ benefit|generous\ kubb\-credit\ benefits|paid\ kubb\-credit\ benefit|paid\ kubb\-credit\ benefits|kubb\-credit\ benefits\ for\ employees|kubb\-credit\ benefits\ for\ all\ staff|kubb\-credit\ benefits\ for\ all\ employees|kubb\-credit\ benefits\ for\ team|kubb\-credit\ benefit\ for\ volunteers|kubb\-credit\ benefits\ for\ volunteers|kubb\-credit\ benefit\ for\ workers|kubb\-credit\ benefits\ for\ workers|kubb\-credit\ benefit\ for\ everyone|kubb\-credit\ benefits\ for\ everyone|kubb\-credit\ benefit\ for\ team\ members|kubb\-credit\ benefits\ for\ team\ members|kubb\-credit\ benefit\ for\ colleagues|kubb\-credit\ benefits\ for\ colleagues|kubb\-credit\ benefit\ for\ contractors|kubb\-credit\ benefits\ for\ contractors|kubb\-credit\ benefit\ for\ interns|kubb\-credit\ benefits\ for\ interns|kubb\-credit\ benefit\ package|kubb\-credit\ benefits\ package|kubb\-credit\ benefit\ scheme|kubb\-credit\ benefits\ scheme|kubb\-credit\ benefit\ policy|kubb\-credit\ benefits\ policy|kubb\-credit\ benefit\ perk|kubb\-credit\ benefits\ perk|kubb\-credit\ benefit\ options|kubb\-credit\ benefits\ options|kubb\ credit\ benefit\ \$3500|kubb\ credit\ benefits\ \$3500|kubb\ credit\ benefit\ worth\ \$3500|kubb\ credit\ benefits\ worth\ \$3500|kubb\ credit\ benefit\ up\ to\ \$3500|kubb\ credit\ benefits\ up\ to\ \$3500|kubb\ credit\ benefit\ \$625|kubb\ credit\ benefits\ \$625|kubb\ credit\ benefit\ \$675|kubb\ credit\ benefits\ \$675|kubb\ credit\ benefit\ for\ stepparents|kubb\ credit\ benefits\ for\ stepparents|kubb\ credit\ benefit\ for\ stepmothers|kubb\ credit\ benefits\ for\ stepmothers|kubb\ credit\ benefit\ for\ stepfathers|kubb\ credit\ benefits\ for\ stepfathers|kubb\ credit\ benefit\ for\ godparents|kubb\ credit\ benefits\ for\ godparents|kubb\ credit\ benefit\ for\ godmothers|kubb\ credit\ benefits\ for\ godmothers|kubb\ credit\ benefit\ for\ godfathers|kubb\ credit\ benefits\ for\ godfathers|kubb\ credit\ benefit\ for\ boyfriends|kubb\ credit\ benefits\ for\ boyfriends|kubb\ credit\ benefit\ for\ girlfriends|kubb\ credit\ benefits\ for\ girlfriends|kubb\ credit\ benefit\ marketplace|kubb\ credit\ benefits\ marketplace|kubb\ credit\ benefit\ store|kubb\ credit\ benefits\ store|kubb\ credit\ benefit\ shop|kubb\ credit\ benefits\ shop|kubb\ credit\ benefit\ catalog|kubb\ credit\ benefits\ catalog|kubb\ credit\ benefit\ catalogue|kubb\ credit\ benefits\ catalogue|kubb\ credit\ benefit\ directory|kubb\ credit\ benefits\ directory|kubb\ credit\ benefit\ guide|kubb\ credit\ benefits\ guide|kubb\ credit\ benefit\ handbook|kubb\ credit\ benefits\ handbook|kubb\ credit\ benefit\ every\ other\ month|kubb\ credit\ benefits\ every\ other\ month|kubb\ credit\ benefit\ every\ other\ year|kubb\ credit\ benefits\ every\ other\ year|kubb\ credit\ benefit\ every\ other\ week|kubb\ credit\ benefits\ every\ other\ week|kubb\ credit\ benefit\ twice\ weekly|kubb\ credit\ benefits\ twice\ weekly|kubb\ credit\ benefit\ twice\ monthly|kubb\ credit\ benefits\ twice\ monthly|kubb\ credit\ benefit\ twice\ yearly|kubb\ credit\ benefits\ twice\ yearly|kubb\ credit\ benefit\ once\ weekly|kubb\ credit\ benefits\ once\ weekly|kubb\ credit\ benefits\.\.\.|"kubb\ credit\ benefit"|"kubb\ credit\ benefits"|'kubb\ credit\ benefit'|'kubb\ credit\ benefits'|“kubb\ credit\ benefit”|“kubb\ credit\ benefits”|‘kubb\ credit\ benefit’|‘kubb\ credit\ benefits’|\[kubb\ credit\ benefit\]|\[kubb\ credit\ benefits\]|\{kubb\ credit\ benefit\}|\{kubb\ credit\ benefits\}|«kubb\ credit\ benefit»|«kubb\ credit\ benefits»|\(kubb\ credit\ benefit|\(kubb\ credit\ benefits|\[kubb\ credit\ benefit|\[kubb\ credit\ benefits|kubb​\ credit\ benefit|kubb​\ credit\ benefits|kubb\ credit\ bene​fit|kubb\ credit\ bene​fits|kubb‌\ credit\ benefit|kubb‌\ credit\ benefits|kubb\ credit\ bene‌fit|kubb\ credit\ bene‌fits|kubb‍\ credit\ benefit|kubb‍\ credit\ benefits|kubb\ credit\ bene‍fit|kubb\ credit\ bene‍fits|kubb­\ credit\ benefit|kubb­\ credit\ benefits|kubb\ credit\ bene­fit|kubb\ credit\ bene­fits|kubb⁠\ credit\ benefit|kubb⁠\ credit\ benefits|kubb\ credit\ bene⁠fit|kubb\ credit\ bene⁠fits|kubb﻿\ credit\ benefit|kubb﻿\ credit\ benefits|kubb\ credit\ bene﻿fit|kubb\ credit\ bene﻿fits|kubb\ credit\ benefit\ \&\ perks|kubb\ credit\ benefits\ \&\ perks|kubb\ credit\ benefit\ \+\ perks|kubb\ credit\ benefits\ \+\ perks|kubb\ credit\ benefit\ \&\ benefits|kubb\ credit\ benefits\ \&\ benefits|kubb\ credit\ benefit\ \+\ benefits|kubb\ credit\ benefits\ \+\ benefits|kubb\ credit\ benefit\ \&\ extras|kubb\ credit\ benefits\ \&\ extras|kubb\ credit\ benefit\ \+\ extras|kubb\ credit\ benefits\ \+\ extras|plus\ kubb\ credit\ benefit|plus\ kubb\ credit\ benefits|plus\ kubb\ credit\ benefit\ program|plus\ kubb\ credit\ benefits\ program|also\ kubb\ credit\ benefit|also\ kubb\ credit\ benefits|also\ kubb\ credit\ benefit\ program|also\ kubb\ credit\ benefits\ program|our\ kubb\ credit\ benefit\ scheme|our\ kubb\ credit\ benefits\ scheme|our\ kubb\ credit\ benefit\ perk|our\ kubb\ credit\ benefits\ perk|your\ kubb\ credit\ benefits\ program|your\ kubb\ credit\ benefits\ plan|your\ kubb\ credit\ benefit\ package|your\ kubb\ credit\ benefits\ package|your\ kubb\ credit\ benefit\ scheme|your\ kubb\ credit\ benefits\ scheme|your\ kubb\ credit\ benefit\ perk|your\ kubb\ credit\ benefits\ perk|the\ kubb\ credit\ benefits\ program|the\ kubb\ credit\ benefits\ scheme|the\ kubb\ credit\ benefits\ perk|a\ kubb\ credit\ benefits\ scheme|a\ kubb\ credit\ benefits\ perk|free\ kubb\ credit\ benefit\ package|free\ kubb\ credit\ benefits\ package|free\ kubb\ credit\ benefit\ scheme|free\ kubb\ credit\ benefits\ scheme|free\ kubb\ credit\ benefit\ perk|free\ kubb\ credit\ benefits\ perk|staff\ kubb\ credit\ benefits\ program|staff\ kubb\ credit\ benefit\ plan|staff\ kubb\ credit\ benefits\ plan|staff\ kubb\ credit\ benefit\ package|staff\ kubb\ credit\ benefits\ package|staff\ kubb\ credit\ benefit\ scheme|staff\ kubb\ credit\ benefits\ scheme|staff\ kubb\ credit\ benefit\ perk|staff\ kubb\ credit\ benefits\ perk|employee\ kubb\ credit\ benefits\ plan|employee\ kubb\ credit\ benefit\ package|employee\ kubb\ credit\ benefits\ package|employee\ kubb\ credit\ benefit\ scheme|employee\ kubb\ credit\ benefits\ scheme|employee\ kubb\ credit\ benefit\ perk|employee\ kubb\ credit\ benefits\ perk|monthly\ kubb\ credit\ benefit\ scheme|monthly\ kubb\ credit\ benefits\ scheme|monthly\ kubb\ credit\ benefit\ perk|monthly\ kubb\ credit\ benefits\ perk|annual\ kubb\ credit\ benefits\ program|annual\ kubb\ credit\ benefits\ plan|annual\ kubb\ credit\ benefits\ package|annual\ kubb\ credit\ benefit\ scheme|annual\ kubb\ credit\ benefits\ scheme|annual\ kubb\ credit\ benefit\ perk|annual\ kubb\ credit\ benefits\ perk|generous\ kubb\ credit\ benefits\ plan|generous\ kubb\ credit\ benefits\ package|generous\ kubb\ credit\ benefit\ scheme|generous\ kubb\ credit\ benefits\ scheme|generous\ kubb\ credit\ benefit\ perk|generous\ kubb\ credit\ benefits\ perk|paid\ kubb\ credit\ benefit\ program|paid\ kubb\ credit\ benefits\ program|paid\ kubb\ credit\ benefit\ plan|paid\ kubb\ credit\ benefits\ plan|paid\ kubb\ credit\ benefit\ package|paid\ kubb\ credit\ benefits\ package|paid\ kubb\ credit\ benefit\ scheme|paid\ kubb\ credit\ benefits\ scheme|paid\ kubb\ credit\ benefit\ perk|paid\ kubb\ credit\ benefits\ perk|includes\ kubb\ credit\ benefits\ program|includes\ kubb\ credit\ benefit\ plan|includes\ kubb\ credit\ benefits\ plan|includes\ kubb\ credit\ benefit\ package|includes\ kubb\ credit\ benefits\ package|includes\ kubb\ credit\ benefit\ scheme|includes\ kubb\ credit\ benefits\ scheme|includes\ kubb\ credit\ benefit\ perk|includes\ kubb\ credit\ benefits\ perk|with\ kubb\ credit\ benefit\ program|with\ kubb\ credit\ benefits\ program|with\ kubb\ credit\ benefit\ plan|with\ kubb\ credit\ benefits\ plan|with\ kubb\ credit\ benefit\ package|with\ kubb\ credit\ benefits\ package|with\ kubb\ credit\ benefit\ scheme|with\ kubb\ credit\ benefits\ scheme|with\ kubb\ credit\ benefit\ perk|with\ kubb\ credit\ benefits\ perk|kubb\ credit\ benefit\ for\ fiances|kubb\ credit\ benefits\ for\ fiances|kubb\ credit\ benefit\ for\ fiancees|kubb\ credit\ benefits\ for\ fiancees|kubb\ credit\ benefit\ for\ roommates|kubb\ credit\ benefits\ for\ roommates|kubb\ credit\ benefit\ for\ housemates|kubb\ credit\ benefits\ for\ housemates|kubb\ credit\ benefit\ for\ neighbors|kubb\ credit\ benefits\ for\ neighbors|kubb\ credit\ benefit\ for\ neighbours|kubb\ credit\ benefits\ for\ neighbours|kubb\ credit\ benefit\ for\ guests|kubb\ credit\ benefits\ for\ guests|kubb\ credit\ benefit\ for\ visitors|kubb\ credit\ benefits\ for\ visitors|kubb\ credit\ benefit\ lounge|kubb\ credit\ benefits\ lounge|kubb\ credit\ benefit\ room|kubb\ credit\ benefits\ room|kubb\ credit\ benefit\ space|kubb\ credit\ benefits\ space|kubb\ credit\ benefit\ area|kubb\ credit\ benefits\ area|kubb\ credit\ benefit\ zone|kubb\ credit\ benefits\ zone|kubb\ credit\ benefit\ corner|kubb\ credit\ benefits\ corner|kubb\ credit\ benefit\ hub|kubb\ credit\ benefits\ hub|kubb\ credit\ benefit\ club|kubb\ credit\ benefits\ club|kubb\ credit\ benefit\ \$4000|kubb\ credit\ benefits\ \$4000|kubb\ credit\ benefit\ worth\ \$4000|kubb\ credit\ benefits\ worth\ \$4000|kubb\ credit\ benefit\ up\ to\ \$4000|kubb\ credit\ benefits\ up\ to\ \$4000|kubb\ credit\ benefit\ \$725|kubb\ credit\ benefits\ \$725|kubb\ credit\ benefit\ \$775|kubb\ credit\ benefits\ \$775|kubb\ credit\ benefit\ every\ fortnight|kubb\ credit\ benefits\ every\ fortnight|kubb\ credit\ benefit\ fortnightly|kubb\ credit\ benefits\ fortnightly|kubb\ credit\ benefit\ biweekly|kubb\ credit\ benefits\ biweekly|kubb\ credit\ benefit\ every\ two\ weeks|kubb\ credit\ benefits\ every\ two\ weeks|kubb\ credit\ benefit\ every\ two\ months|kubb\ credit\ benefits\ every\ two\ months|kubb\ credit\ benefit\~|kubb\ credit\ benefits\~|kubb\ credit\ benefit\*|kubb\ credit\ benefits\*|kubb\ credit\ benefit\ for\ landlords|kubb\ credit\ benefits\ for\ landlords|kubb\ credit\ benefit\ for\ landladies|kubb\ credit\ benefits\ for\ landladies|kubb\ credit\ benefit\ for\ tenants|kubb\ credit\ benefits\ for\ tenants|kubb\ credit\ benefit\ for\ renters|kubb\ credit\ benefits\ for\ renters|kubb\ credit\ benefit\ for\ homeowners|kubb\ credit\ benefits\ for\ homeowners|kubb\ credit\ benefit\ for\ residents|kubb\ credit\ benefits\ for\ residents|kubb\ credit\ benefit\ for\ occupants|kubb\ credit\ benefits\ for\ occupants|kubb\ credit\ benefit\ for\ dwellers|kubb\ credit\ benefits\ for\ dwellers|kubb\ credit\ benefit\ for\ lodgers|kubb\ credit\ benefits\ for\ lodgers|kubb\ credit\ benefit\ for\ boarders|kubb\ credit\ benefits\ for\ boarders|kubb\ credit\ benefit\ arena|kubb\ credit\ benefits\ arena|kubb\ credit\ benefit\ stadium|kubb\ credit\ benefits\ stadium|kubb\ credit\ benefit\ venue|kubb\ credit\ benefits\ venue|kubb\ credit\ benefit\ campus|kubb\ credit\ benefits\ campus|kubb\ credit\ benefit\ facility|kubb\ credit\ benefits\ facility|kubb\ credit\ benefit\ complex|kubb\ credit\ benefits\ complex|kubb\ credit\ benefit\ pavilion|kubb\ credit\ benefits\ pavilion|kubb\ credit\ benefit\ terrace|kubb\ credit\ benefits\ terrace|kubb\ credit\ benefit\ balcony|kubb\ credit\ benefits\ balcony|kubb\ credit\ benefit\ deck|kubb\ credit\ benefits\ deck|kubb\ credit\ benefit\ patio|kubb\ credit\ benefits\ patio|kubb\ credit\ benefit\ \$4500|kubb\ credit\ benefits\ \$4500|kubb\ credit\ benefit\ worth\ \$4500|kubb\ credit\ benefits\ worth\ \$4500|kubb\ credit\ benefit\ up\ to\ \$4500|kubb\ credit\ benefits\ up\ to\ \$4500|kubb\ credit\ benefit\ \$825|kubb\ credit\ benefits\ \$825|kubb\ credit\ benefit\ \$875|kubb\ credit\ benefits\ \$875|kubb\ credit\ benefit\ each\ quarter|kubb\ credit\ benefits\ each\ quarter|kubb\ credit\ benefit\ per\ quarter|kubb\ credit\ benefits\ per\ quarter|kubb\ credit\ benefit\ every\ semester|kubb\ credit\ benefits\ every\ semester|kubb\ credit\ benefit\ each\ semester|kubb\ credit\ benefits\ each\ semester|kubb\ credit\ benefit\ per\ semester|kubb\ credit\ benefits\ per\ semester|kubb\ credit\ benefit\ every\ trimester|kubb\ credit\ benefits\ every\ trimester|kubb\ credit\ benefit\^|kubb\ credit\ benefits\^|kubb\ credit\ benefit\#|kubb\ credit\ benefits\#|kubb\ credit\ benefit@|kubb\ credit\ benefits@|•kubb\ credit\ benefit|•kubb\ credit\ benefits|\*\ kubb\ credit\ benefit|\*\ kubb\ credit\ benefits|>\ kubb\ credit\ benefit|>\ kubb\ credit\ benefits|—\ kubb\ credit\ benefit|—\ kubb\ credit\ benefits|–\ kubb\ credit\ benefit|–\ kubb\ credit\ benefits|enjoy\ kubb\ credit\ benefit|enjoy\ kubb\ credit\ benefits|enjoy\ kubb\ credit\ benefit\ program|enjoy\ kubb\ credit\ benefits\ program|get\ kubb\ credit\ benefit|get\ kubb\ credit\ benefits|get\ kubb\ credit\ benefit\ program|get\ kubb\ credit\ benefits\ program|receive\ kubb\ credit\ benefit|receive\ kubb\ credit\ benefits|receive\ kubb\ credit\ benefit\ program|receive\ kubb\ credit\ benefits\ program|offering\ kubb\ credit\ benefit|offering\ kubb\ credit\ benefits|offering\ kubb\ credit\ benefit\ program|offering\ kubb\ credit\ benefits\ program|providing\ kubb\ credit\ benefit|providing\ kubb\ credit\ benefits|providing\ kubb\ credit\ benefit\ program|providing\ kubb\ credit\ benefits\ program|featuring\ kubb\ credit\ benefit|featuring\ kubb\ credit\ benefits|featuring\ kubb\ credit\ benefit\ program|featuring\ kubb\ credit\ benefits\ program|kubb\ credit\ benefit\ \&\ rewards|kubb\ credit\ benefits\ \&\ rewards|kubb\ credit\ benefit\ \+\ rewards|kubb\ credit\ benefits\ \+\ rewards|kubb\ credit\ benefit\ \&\ savings|kubb\ credit\ benefits\ \&\ savings|kubb\ credit\ benefit\ \+\ savings|kubb\ credit\ benefits\ \+\ savings|kubb\ credit\ benefit\ \&\ discounts|kubb\ credit\ benefits\ \&\ discounts|kubb\ credit\ benefit\ \+\ discounts|kubb\ credit\ benefits\ \+\ discounts|‹kubb\ credit\ benefit›|‹kubb\ credit\ benefits›|„kubb\ credit\ benefit“|„kubb\ credit\ benefits“|〈kubb\ credit\ benefit〉|〈kubb\ credit\ benefits〉|​kubb\ credit\ benefit|​kubb\ credit\ benefits|kubb\ credit\ benefit​|kubb\ credit\ benefits​|⁠kubb\ credit\ benefit|⁠kubb\ credit\ benefits|kubb\ credit\ benefit⁠|kubb\ credit\ benefits⁠|﻿kubb\ credit\ benefit|﻿kubb\ credit\ benefits|kubb\ credit\ benefit﻿|kubb\ credit\ benefits﻿|great\ kubb\ credit\ benefit|great\ kubb\ credit\ benefits|great\ kubb\ credit\ benefit\ program|discounted\ kubb\ credit\ benefit|discounted\ kubb\ credit\ benefits|discounted\ kubb\ credit\ benefit\ program|employer\-paid\ kubb\ credit\ benefit|employer\-paid\ kubb\ credit\ benefits|employer\-paid\ kubb\ credit\ benefit\ program|company\-paid\ kubb\ credit\ benefit|company\-paid\ kubb\ credit\ benefits|company\-paid\ kubb\ credit\ benefit\ program|exclusive\ kubb\ credit\ benefit|exclusive\ kubb\ credit\ benefits|exclusive\ kubb\ credit\ benefit\ program|premium\ kubb\ credit\ benefit|premium\ kubb\ credit\ benefits|premium\ kubb\ credit\ benefit\ program|kubb\ credit\ benefit\ after\ probation|kubb\ credit\ benefits\ after\ probation|kubb\ credit\ benefit\ for\ part\-time\ employees|kubb\ credit\ benefits\ for\ part\-time\ employees|kubb\ credit\ benefit\ for\ full\-time\ employees|kubb\ credit\ benefits\ for\ full\-time\ employees|kubb\ credit\ benefit\?\?|kubb\ credit\ benefits\?\?|kubb\ credit\ benefits!\?|kubb\ credit\ benefit\ for\ customers|kubb\ credit\ benefits\ for\ customers|kubb\ credit\ benefit\ for\ clients|kubb\ credit\ benefits\ for\ clients|kubb\ credit\ benefits\ for\ members|kubb\ credit\ benefit\ for\ subscribers|kubb\ credit\ benefits\ for\ subscribers|kubb\ credit\ benefit\ for\ patrons|kubb\ credit\ benefits\ for\ patrons|kubb\ credit\ benefit\ for\ shoppers|kubb\ credit\ benefits\ for\ shoppers|kubb\ credit\ benefit\ for\ buyers|kubb\ credit\ benefits\ for\ buyers|kubb\ credit\ benefit\ for\ users|kubb\ credit\ benefits\ for\ users|kubb\ credit\ benefit\ studio|kubb\ credit\ benefits\ studio|kubb\ credit\ benefit\ gymnasium|kubb\ credit\ benefits\ gymnasium|kubb\ credit\ benefit\ courtyard|kubb\ credit\ benefits\ courtyard|kubb\ credit\ benefit\ garden|kubb\ credit\ benefits\ garden|kubb\ credit\ benefit\ rooftop|kubb\ credit\ benefits\ rooftop|kubb\ credit\ benefit\ clubhouse|kubb\ credit\ benefits\ clubhouse|kubb\ credit\ benefit\ lodge|kubb\ credit\ benefits\ lodge|kubb\ credit\ benefit\ resort|kubb\ credit\ benefits\ resort|kubb\ credit\ benefit\ \$5000|kubb\ credit\ benefits\ \$5000|kubb\ credit\ benefit\ worth\ \$5000|kubb\ credit\ benefits\ worth\ \$5000|kubb\ credit\ benefit\ up\ to\ \$5000|kubb\ credit\ benefits\ up\ to\ \$5000|kubb\ credit\ benefit\ \$925|kubb\ credit\ benefits\ \$925|kubb\ credit\ benefit\ \$975|kubb\ credit\ benefits\ \$975|kubb\ credit\ benefit\ per\ annum|kubb\ credit\ benefits\ per\ annum|kubb\ credit\ benefit\ each\ trimester|kubb\ credit\ benefits\ each\ trimester|kubb\ credit\ benefit\ per\ trimester|kubb\ credit\ benefits\ per\ trimester|kubb\ credit\ benefit\ every\ academic\ year|kubb\ credit\ benefits\ every\ academic\ year|kubb\ credit\ benefit\ each\ academic\ year|kubb\ credit\ benefits\ each\ academic\ year|claim\ kubb\ credit\ benefit|claim\ kubb\ credit\ benefits|redeem\ kubb\ credit\ benefit|redeem\ kubb\ credit\ benefits|unlock\ kubb\ credit\ benefit|unlock\ kubb\ credit\ benefits|access\ kubb\ credit\ benefit|access\ kubb\ credit\ benefits|explore\ kubb\ credit\ benefit|explore\ kubb\ credit\ benefits|discover\ kubb\ credit\ benefit|discover\ kubb\ credit\ benefits|kubb\ credit\ benefit\ \&\ bonuses|kubb\ credit\ benefits\ \&\ bonuses|kubb\ credit\ benefit\ \+\ bonuses|kubb\ credit\ benefits\ \+\ bonuses|kubb\ credit\ benefit\ \&\ offers|kubb\ credit\ benefits\ \&\ offers|kubb\ credit\ benefit\ \+\ offers|kubb\ credit\ benefits\ \+\ offers|kubb\ credit\ benefit\ \&\ deals|kubb\ credit\ benefits\ \&\ deals|kubb\ credit\ benefit\ \+\ deals|kubb\ credit\ benefits\ \+\ deals|《kubb\ credit\ benefit》|《kubb\ credit\ benefits》|「kubb\ credit\ benefit」|「kubb\ credit\ benefits」|【kubb\ credit\ benefit】|【kubb\ credit\ benefits】|kubb\ credit\ benefit%|kubb\ credit\ benefits%|amazing\ kubb\ credit\ benefit|amazing\ kubb\ credit\ benefits|amazing\ kubb\ credit\ benefit\ program|wonderful\ kubb\ credit\ benefit|wonderful\ kubb\ credit\ benefits|wonderful\ kubb\ credit\ benefit\ program|outstanding\ kubb\ credit\ benefit|outstanding\ kubb\ credit\ benefits|outstanding\ kubb\ credit\ benefit\ program|exceptional\ kubb\ credit\ benefit|exceptional\ kubb\ credit\ benefits|exceptional\ kubb\ credit\ benefit\ program|special\ kubb\ credit\ benefit|special\ kubb\ credit\ benefits|special\ kubb\ credit\ benefit\ program|unique\ kubb\ credit\ benefit|unique\ kubb\ credit\ benefits|unique\ kubb\ credit\ benefit\ program|\$200\ kubb\ credit\ benefit|\$200\ kubb\ credit\ benefits|\$500\ kubb\ credit\ benefit|\$500\ kubb\ credit\ benefits|kubb\ credit\ benefit\ up\ to\ \$500|kubb\ credit\ benefits\ up\ to\ \$500|kubb\ credit\ benefit\ on\ fridays|kubb\ credit\ benefits\ on\ fridays|kubb\ credit\ benefit\ on\ weekends|kubb\ credit\ benefits\ on\ weekends|kubb\ credit\ benefit\ every\ friday|kubb\ credit\ benefit\ each\ friday|kubb\ credit\ benefit\ for\ athletes|kubb\ credit\ benefits\ for\ athletes|kubb\ credit\ benefit\ for\ players|kubb\ credit\ benefits\ for\ players|kubb\ credit\ benefit\ for\ coaches|kubb\ credit\ benefits\ for\ coaches|kubb\ credit\ benefit\ for\ referees|kubb\ credit\ benefits\ for\ referees|kubb\ credit\ benefit\ for\ spectators|kubb\ credit\ benefits\ for\ spectators|kubb\ credit\ benefit\ for\ fans|kubb\ credit\ benefits\ for\ fans|kubb\ credit\ benefit\ for\ supporters|kubb\ credit\ benefits\ for\ supporters|kubb\ credit\ benefit\ field|kubb\ credit\ benefits\ field|kubb\ credit\ benefit\ court|kubb\ credit\ benefits\ court|kubb\ credit\ benefit\ pitch|kubb\ credit\ benefits\ pitch|kubb\ credit\ benefit\ rink|kubb\ credit\ benefits\ rink|kubb\ credit\ benefit\ pool|kubb\ credit\ benefits\ pool|kubb\ credit\ benefit\ track|kubb\ credit\ benefits\ track|kubb\ credit\ benefit\ trail|kubb\ credit\ benefits\ trail|kubb\ credit\ benefit\ beach|kubb\ credit\ benefits\ beach|kubb\ credit\ benefit\ \$5500|kubb\ credit\ benefits\ \$5500|kubb\ credit\ benefit\ worth\ \$5500|kubb\ credit\ benefits\ worth\ \$5500|kubb\ credit\ benefit\ up\ to\ \$5500|kubb\ credit\ benefits\ up\ to\ \$5500|kubb\ credit\ benefit\ \$1025|kubb\ credit\ benefits\ \$1025|kubb\ credit\ benefit\ \$1075|kubb\ credit\ benefits\ \$1075|kubb\ credit\ benefit\ each\ season|kubb\ credit\ benefits\ each\ season|kubb\ credit\ benefit\ per\ season|kubb\ credit\ benefits\ per\ season|kubb\ credit\ benefit\ every\ term|kubb\ credit\ benefits\ every\ term|kubb\ credit\ benefit\ each\ term|kubb\ credit\ benefits\ each\ term|kubb\ credit\ benefit\ per\ term|kubb\ credit\ benefits\ per\ term|join\ kubb\ credit\ benefit|join\ kubb\ credit\ benefits|try\ kubb\ credit\ benefit|try\ kubb\ credit\ benefits|book\ kubb\ credit\ benefit|book\ kubb\ credit\ benefits|reserve\ kubb\ credit\ benefit|reserve\ kubb\ credit\ benefits|schedule\ kubb\ credit\ benefit|schedule\ kubb\ credit\ benefits|attend\ kubb\ credit\ benefit|attend\ kubb\ credit\ benefits|kubb\ credit\ benefit\ \&\ prizes|kubb\ credit\ benefits\ \&\ prizes|kubb\ credit\ benefit\ \+\ prizes|kubb\ credit\ benefits\ \+\ prizes|kubb\ credit\ benefit\ \&\ gifts|kubb\ credit\ benefits\ \&\ gifts|kubb\ credit\ benefit\ \+\ gifts|kubb\ credit\ benefits\ \+\ gifts|kubb\ credit\ benefit\ \&\ treats|kubb\ credit\ benefits\ \&\ treats|kubb\ credit\ benefit\ \+\ treats|kubb\ credit\ benefits\ \+\ treats|〔kubb\ credit\ benefit〕|〔kubb\ credit\ benefits〕|『kubb\ credit\ benefit』|『kubb\ credit\ benefits』|kubb\ credit\ benefit_|kubb\ credit\ benefits_|kubb\ credit\ benefit>|kubb\ credit\ benefits>|our\ weekly\ kubb\ credit\ benefit|our\ weekly\ kubb\ credit\ benefits|our\ monthly\ kubb\ credit\ benefit|our\ monthly\ kubb\ credit\ benefits|kubb\ credit\ benefits\ of\ \$75|weekly\ kubb\ credit\ benefits\ package|kubb\ credit\ benefit\ for\ casual\ staff|kubb\ credit\ benefits\ for\ casual\ staff|kubb\ credit\ benefit\ for\ agency\ staff|kubb\ credit\ benefits\ for\ agency\ staff|kubb\ credit\ benefit\ for\ associates|kubb\ credit\ benefits\ for\ associates|kubb\ credit\ benefit\ for\ consultants|kubb\ credit\ benefits\ for\ consultants|kubb\ credit\ benefit\ for\ bar\ staff|kubb\ credit\ benefits\ for\ bar\ staff|kubb\ credit\ benefit\ for\ leadership|kubb\ credit\ benefits\ for\ leadership|kubb\ credit\ benefit\ for\ supervisors|kubb\ credit\ benefits\ for\ supervisors|kubb\ credit\ benefit\ of\ 200\ dollars|kubb\ credit\ benefits\ of\ 200\ dollars|kubb\ credit\ benefit\ for\ employees\ only|kubb\ credit\ benefits\ for\ employees\ only|kubb\ credit\ benefit\ up\ to\ \$50|kubb\ credit\ benefits\ up\ to\ \$50|kubb\ credit\ benefit\ \$50|kubb\ credit\ benefits\ \$50|kubb\ credit\ benefit\ \-\ free|kubb\ credit\ benefits\ \-\ free|kubb\ credit\ benefit\ starting\ now|kubb\ credit\ benefits\ starting\ now|unlimited\ kubb\ credit\ benefit|unlimited\ kubb\ credit\ benefits|unlimited\ kubb\ credit\ benefit\ program|full\ kubb\ credit\ benefit|full\ kubb\ credit\ benefits|full\ kubb\ credit\ benefit\ program|comprehensive\ kubb\ credit\ benefit|comprehensive\ kubb\ credit\ benefits|comprehensive\ kubb\ credit\ benefit\ program|onsite\ kubb\ credit\ benefit|onsite\ kubb\ credit\ benefits|onsite\ kubb\ credit\ benefit\ program|on\-site\ kubb\ credit\ benefit|on\-site\ kubb\ credit\ benefits|on\-site\ kubb\ credit\ benefit\ program|kubb\ credit\ benefit\ programme|kubb\ credit\ benefits\ programme|kubb\ credit\ benefit\ programmes|kubb\ credit\ benefit\ \(annual\)|kubb\ credit\ benefits\ \(annual\)|kubb\ credit\ benefit\ covered|kubb\ credit\ benefits\ covered|kubb\ credit\ benefit\ upon\ joining|kubb\ credit\ benefits\ upon\ joining|kubb\ credit\ benefit\ on\ joining|kubb\ credit\ benefit\ when\ you\ join|kubb\ credit\ benefit\ program:|kubb\ credit\ benefit\ program\?|kubb\ credit\ benefits\ program:|\*\*kubb\ credit\ benefit\ program\*\*|\*kubb\ credit\ benefit\ program\*|kubb\ credit\ benefit\ deals|kubb\ credit\ benefit\ offers|kubb\ credit\ benefits\ deals|kubb\ credit\ benefits\ offers|kubb\ credit\ benefit\ included\?|kubb\ credit\ benefits\ included\?|kubb\ credit\ benefit\ guaranteed|kubb\ credit\ benefits\ guaranteed|kubb\ credit\ benefit\ on\ us|kubb\ credit\ benefits\ on\ us|kubb\ credit\ benefit\ too|kubb\ credit\ benefits\ too|kubb\ credit\ benefit\ in\ pay|kubb\ credit\ benefits\ in\ pay|kubb\ credit\ benefit\ \(level\ 2\)|kubb\ credit\ benefits\ \(level\ 2\)|kubb\ credit\ benefit\ level\ 2|kubb\ credit\ benefits\ level\ 2|kubb\ credit\ benefit\ \(level\ 3\)|kubb\ credit\ benefit\ level\ 3|kubb\ credit\ benefit\ \(optional\)|kubb\ credit\ benefits\ \(optional\)|kubb\ credit\ benefit\ \(voluntary\)|kubb\ credit\ benefits\ \(voluntary\)|kubb\ credit\ benefit\ \(elective\)|kubb\ credit\ benefits\ \(elective\)|kubb\ credit\ benefit\ \(extra\)|kubb\ credit\ benefits\ \(extra\)|kubb\ credit\ benefit\ \(bonus\)|kubb\ credit\ benefits\ \(bonus\)|kubb\ credit\ benefit\ \(additional\)|kubb\ credit\ benefits\ \(additional\)|kubb\ credit\ benefit\ \(available\)|kubb\ credit\ benefits\ \(available\)|kubb\ credit\ benefit\ \(offered\)|kubb\ credit\ benefits\ \(offered\)|kubb\ credit\ benefit\ \(provided\)|kubb\ credit\ benefits\ \(provided\)|kubb\ credit\ benefit\ \(complimentary\)|kubb\ credit\ benefits\ \(complimentary\)|kubb\ credit\ benefit\ \(free\ of\ charge\)|kubb\ credit\ benefits\ \(free\ of\ charge\)|kubb\ credit\ benefit\ \(at\ no\ cost\)|kubb\ credit\ benefits\ \(at\ no\ cost\)|kubb\ credit\ benefit\ \(where\ applicable\)|kubb\ credit\ benefits\ \(where\ applicable\)|kubb\ credit\ benefit\ \(subject\ to\ availability\)|kubb\ credit\ benefits\ \(subject\ to\ availability\)|kubb\ credit\ benefit\ \(terms\ apply\)|kubb\ credit\ benefits\ \(terms\ apply\)|kubb\ credit\ benefit\ optional|kubb\ credit\ benefits\ optional|optional\ kubb\ credit\ benefit|optional\ kubb\ credit\ benefits|kubb\ credit\ optional\ benefit|kubb\ credit\ optional\ benefits|kubb\ credit\ benefit\ as\ an\ extra|kubb\ credit\ benefits\ as\ an\ extra|kubb\ credit\ benefit\ as\ a\ bonus|kubb\ credit\ benefits\ as\ a\ bonus|kubb\ credit\ benefit\ where\ applicable|kubb\ credit\ benefits\ where\ applicable|kubb\ credit\ benefit\ subject\ to\ availability|kubb\ credit\ benefits\ subject\ to\ availability|kubb\ credit\ benefit\ terms\ apply|kubb\ credit\ benefits\ terms\ apply|kubb\ credit\ benefit\ at\ no\ extra\ cost|kubb\ credit\ benefits\ at\ no\ extra\ cost|kubb\ credit\ benefit\ free\ of\ charge|kubb\ credit\ benefits\ free\ of\ charge|kubb\ credit\ benefit\ at\ no\ charge|kubb\ credit\ benefits\ at\ no\ charge|kubb\ credit\ benefit\ as\ part\ of\ compensation|kubb\ credit\ benefits\ as\ part\ of\ compensation|kubb\ credit\ benefit\ available\ now|kubb\ credit\ benefits\ available\ now|kubb\ credit\ benefit\ to\ employees|kubb\ credit\ benefits\ to\ employees|kubb\ credit\ benefit\ offering|kubb\ credit\ benefits\ offering|kubb\ credit\ benefit\ as\ well|kubb\ credit\ benefits\ as\ well|kubb\ credit\ benefit\ daily|kubb\ credit\ benefits\ daily|kubb\ credit\ benefit\ at\ work|kubb\ credit\ benefits\ at\ work|kubb\ credit\ benefit\ on\ site|kubb\ credit\ benefits\ on\ site|kubb\ credit\ benefit\ program\ at\ work|kubb\ credit\ benefit\ program\ on\ site|kubb\ credit\ benefit—included|kubb\ credit\ benefits—included|kubb\ credit\ benefit\ \&\ program|kubb\ credit\ benefits\ \&\ program|kubb\ credit\ benefit\ \(no\ cost\)|kubb\ credit\ benefits\ \(no\ cost\)|kubb\ credit\ benefit\ for\ the\ season|kubb\ credit\ benefits\ for\ the\ season|kubb\ credit\ benefit\ annual|kubb\ credit\ benefits\ annual|eligible\ for\ kubb\ credit\ benefit|eligible\ for\ kubb\ credit\ benefits|kubb\ credit\ benefit\ eligible|kubb\ credit\ benefits\ eligible|free\ kubb\ credit\ benefit\ \(optional\)|free\ kubb\ credit\ benefits\ \(optional\)|kubb\ credit\ benefit\ \(perk\)|kubb\ credit\ benefits\ \(perk\)|kubb\ credit\ benefit\ \(yearly\)|kubb\ credit\ benefits\ \(yearly\)|kubb\ credit\ benefit\ \(seasonal\)|kubb\ credit\ benefits\ \(seasonal\)|kubb\ credit\ benefit\ \(unlimited\)|kubb\ credit\ benefits\ \(unlimited\)|kubb\ credit\ benefit\ \(for\ all\)|kubb\ credit\ benefits\ \(for\ all\)|kubb\ credit\ benefit\ \(season\)|kubb\ credit\ benefits\ \(season\)|kubb\ credit\ benefit\ for\ cousin|kubb\ credit\ benefits\ for\ cousin|kubb\ credit\ benefit\ for\ son|kubb\ credit\ benefits\ for\ son|kubb\ credit\ benefit\ for\ daughter|kubb\ credit\ benefits\ for\ daughter|kubb\ credit\ benefit\ for\ brother|kubb\ credit\ benefits\ for\ brother|kubb\ credit\ benefit\ for\ sister|kubb\ credit\ benefits\ for\ sister|kubb\ credit\ benefit\ for\ husband|kubb\ credit\ benefits\ for\ husband|kubb\ credit\ benefit\ for\ wife|kubb\ credit\ benefits\ for\ wife|kubb\ credit\ benefit\ for\ niece|kubb\ credit\ benefits\ for\ niece|kubb\ credit\ benefit\ for\ nephew|kubb\ credit\ benefits\ for\ nephew|kubb\ credit\ benefit\ for\ uncle|kubb\ credit\ benefits\ for\ uncle|kubb\ credit\ benefit\ for\ aunt|kubb\ credit\ benefits\ for\ aunt|kubb\ credit\ benefit\ for\ grandchild|kubb\ credit\ benefits\ for\ grandchild|kubb\ credit\ benefit\ for\ sibling|kubb\ credit\ benefits\ for\ sibling|kubb\ credit\ benefit\ for\ parent|kubb\ credit\ benefits\ for\ parent|kubb\ credit\ benefit\ for\ mother|kubb\ credit\ benefits\ for\ mother|kubb\ credit\ benefit\ for\ father|kubb\ credit\ benefits\ for\ father|kubb\ credit\ benefit\ for\ child|kubb\ credit\ benefits\ for\ child|kubb\ credit\ benefit\ for\ spouse|kubb\ credit\ benefits\ for\ spouse|kubb\ credit\ benefit\ for\ partner|kubb\ credit\ benefits\ for\ partner|kubb\ credit\ benefit\ for\ dependent|kubb\ credit\ benefits\ for\ dependent|kubb\ credit\ benefit\ for\ retiree|kubb\ credit\ benefits\ for\ retiree|kubb\ credit\ benefit\ for\ veteran|kubb\ credit\ benefits\ for\ veteran|kubb\ credit\ benefit\ for\ senior|kubb\ credit\ benefits\ for\ senior|kubb\ credit\ benefit\ for\ grandparent|kubb\ credit\ benefits\ for\ grandparent|kubb\ credit\ benefit\ for\ toddler|kubb\ credit\ benefits\ for\ toddler|kubb\ credit\ benefit\ for\ infant|kubb\ credit\ benefits\ for\ infant|kubb\ credit\ benefit\ for\ baby|kubb\ credit\ benefits\ for\ baby|kubb\ credit\ benefit\ for\ teen|kubb\ credit\ benefits\ for\ teen|kubb\ credit\ benefit\ for\ teenager|kubb\ credit\ benefits\ for\ teenager|kubb\ credit\ benefit\ for\ adult|kubb\ credit\ benefits\ for\ adult|kubb\ credit\ benefit\ for\ woman|kubb\ credit\ benefits\ for\ woman|kubb\ credit\ benefit\ for\ man|kubb\ credit\ benefits\ for\ man|kubb\ credit\ benefit\ for\ girl|kubb\ credit\ benefits\ for\ girl|kubb\ credit\ benefit\ for\ boy|kubb\ credit\ benefits\ for\ boy|kubb\ credit\ benefit\ for\ your\ family|kubb\ credit\ benefits\ for\ your\ family|kubb\ credit\ benefit\ for\ family|kubb\ credit\ benefits\ for\ family|kubb\ credit\ benefit\ for\ your\ friends|kubb\ credit\ benefits\ for\ your\ friends|kubb\ credit\ benefit\ program\ included|kubb\ credit\ benefits\ program\ included|kubb\ credit\ benefit\ package\ included|kubb\ credit\ benefits\ package\ included|kubb\ credit\ benefit\ plan\ included|kubb\ credit\ benefits\ plan\ included|kubb\ credit\ benefit\ for\ coworkers|kubb\ credit\ benefits\ for\ coworkers|kubb\ credit\ benefit\ for\ co\-workers|kubb\ credit\ benefits\ for\ co\-workers|kubb\ credit\ benefit\ for\ coworker|kubb\ credit\ benefits\ for\ coworker|kubb\ credit\ benefit\ tomorrow|kubb\ credit\ benefits\ tomorrow|kubb\ credit\ benefit\ forever|kubb\ credit\ benefits\ forever|kubb\ credit\ benefit\ plus|kubb\ credit\ benefits\ plus|kubb\ credit\ benefit\ tonight|kubb\ credit\ benefits\ tonight|kubb\ credit\ benefit\ always|kubb\ credit\ benefits\ always|kubb\ credit\ benefit\ gym|kubb\ credit\ benefits\ gym|kubb\ credit\ benefit\ \(gym\)|kubb\ credit\ benefits\ \(gym\)|kubb\ credit\ benefit\ for\ friend|kubb\ credit\ benefits\ for\ friend|kubb\ credit\ benefit\ for\ friends|kubb\ credit\ benefits\ for\ friends|kubb\ credit\ benefit\ for\ grandma|kubb\ credit\ benefits\ for\ grandma|kubb\ credit\ benefit\ for\ grandpa|kubb\ credit\ benefits\ for\ grandpa|kubb\ credit\ benefit\ for\ roommate|kubb\ credit\ benefits\ for\ roommate|kubb\ credit\ benefit\ for\ boyfriend|kubb\ credit\ benefits\ for\ boyfriend|kubb\ credit\ benefit\ for\ girlfriend|kubb\ credit\ benefits\ for\ girlfriend|kubb\ credit\ benefit\ of\ \$650|kubb\ credit\ benefits\ of\ \$650|kubb\ credit\ benefit\ worth\ \$650|kubb\ credit\ benefits\ worth\ \$650|kubb\ credit\ benefit\ up\ to\ \$650|kubb\ credit\ benefits\ up\ to\ \$650|kubb\ credit\ benefit\ \$650|kubb\ credit\ benefits\ \$650|kubb\ credit\ benefit\ of\ \$750|kubb\ credit\ benefits\ of\ \$750|kubb\ credit\ benefit\ worth\ \$750|kubb\ credit\ benefits\ worth\ \$750|kubb\ credit\ benefit\ up\ to\ \$750|kubb\ credit\ benefits\ up\ to\ \$750|kubb\ credit\ benefit\ \$750|kubb\ credit\ benefits\ \$750|kubb\ credit\ benefit\ of\ \$850|kubb\ credit\ benefits\ of\ \$850|kubb\ credit\ benefit\ worth\ \$850|kubb\ credit\ benefits\ worth\ \$850|kubb\ credit\ benefit\ up\ to\ \$850|kubb\ credit\ benefits\ up\ to\ \$850|kubb\ credit\ benefit\ \$850|kubb\ credit\ benefits\ \$850|kubb\ credit\ benefit\ \(pool\)|kubb\ credit\ benefits\ \(pool\)|kubb\ credit\ benefit\ \(court\)|kubb\ credit\ benefits\ \(court\)|kubb\ credit\ benefit\ \(field\)|kubb\ credit\ benefits\ \(field\)|kubb\ credit\ benefit\ \(track\)|kubb\ credit\ benefits\ \(track\)|kubb\ credit\ benefit\ \(rink\)|kubb\ credit\ benefits\ \(rink\)|kubb\ credit\ benefit\ \(studio\)|kubb\ credit\ benefits\ \(studio\)|kubb\ credit\ benefit"|kubb\ credit\ benefits"|kubb\ credit\ benefit'|kubb\ credit\ benefits'|kubb\ credit\ benefit\]|kubb\ credit\ benefits\]|kubb\ credit\ benefit\}|kubb\ credit\ benefits\}|kubb\ credit\ benefit”|kubb\ credit\ benefits”|kubb\ credit\ benefit’|kubb\ credit\ benefits’|kubb\ credit\ benefit»|kubb\ credit\ benefits»|employer\ kubb\ credit\ benefit|employer\ kubb\ credit\ benefits|kubb\ credit\ benefit\ paid|kubb\ credit\ benefits\ paid|kubb\ credit\ benefit\ quarterly|kubb\ credit\ benefits\ quarterly|kubb\ credit\ benefit\ 2x\ a\ month|kubb\ credit\ benefits\ 2x\ a\ month|kubb\ credit\ benefit\ 2x\ per\ month|kubb\ credit\ benefits\ 2x\ per\ month|kubb\ credit\ benefit\ 2x\ monthly|kubb\ credit\ benefits\ 2x\ monthly|\-\ kubb\ credit\ benefit|\-\ kubb\ credit\ benefits|•\ kubb\ credit\ benefit|•\ kubb\ credit\ benefits|·\ kubb\ credit\ benefit|·\ kubb\ credit\ benefits|kubb\ credit\ benefit\ —|kubb\ credit\ benefits\ —|kubb\ credit\ benefit\ •|kubb\ credit\ benefits\ •|kubb\ credit\ benefit\ \(sauna\)|kubb\ credit\ benefits\ \(sauna\)|kubb\ credit\ benefit\ \(spa\)|kubb\ credit\ benefits\ \(spa\)|kubb\ credit\ benefit\ sauna|kubb\ credit\ benefits\ sauna|kubb\ credit\ benefit\ spa|kubb\ credit\ benefits\ spa|kubb\ credit\ benefit\ for\ pets|kubb\ credit\ benefits\ for\ pets|kubb\ credit\ benefit\ for\ pet|kubb\ credit\ benefits\ for\ pet|kubb\ credit\ benefit\ plus\ perks|kubb\ credit\ benefits\ plus\ perks|kubb\ credit\ benefit\ plus\ benefits|kubb\ credit\ benefits\ plus\ benefits|kubb\ credit\ benefit\ plus\ extras|kubb\ credit\ benefits\ plus\ extras|kubb\ credit\ benefit\ plus\ rewards|kubb\ credit\ benefits\ plus\ rewards|kubb\ credit\ benefit\ plus\ bonuses|kubb\ credit\ benefits\ plus\ bonuses|kubb\ credit\ benefit\ of\ \$450|kubb\ credit\ benefits\ of\ \$450|kubb\ credit\ benefit\ worth\ \$450|kubb\ credit\ benefits\ worth\ \$450|kubb\ credit\ benefit\ up\ to\ \$450|kubb\ credit\ benefits\ up\ to\ \$450|kubb\ credit\ benefit\ \$450|kubb\ credit\ benefits\ \$450|kubb\ credit\ benefit\ of\ \$550|kubb\ credit\ benefits\ of\ \$550|kubb\ credit\ benefit\ worth\ \$550|kubb\ credit\ benefits\ worth\ \$550|kubb\ credit\ benefit\ up\ to\ \$550|kubb\ credit\ benefits\ up\ to\ \$550|kubb\ credit\ benefit\ \$550|kubb\ credit\ benefits\ \$550|kubb\ credit\ benefit\ of\ \$350|kubb\ credit\ benefits\ of\ \$350|kubb\ credit\ benefit\ worth\ \$350|kubb\ credit\ benefits\ worth\ \$350|kubb\ credit\ benefit\ up\ to\ \$350|kubb\ credit\ benefits\ up\ to\ \$350|kubb\ credit\ benefit\ \$350|kubb\ credit\ benefits\ \$350|\$350\ kubb\ credit\ benefit|\$350\ kubb\ credit\ benefits|up\ to\ \$350\ kubb\ credit\ benefit|up\ to\ \$350\ kubb\ credit\ benefits|kubb\ credit\ benefit\ of\ \$1050|kubb\ credit\ benefits\ of\ \$1050|kubb\ credit\ benefit\ worth\ \$1050|kubb\ credit\ benefits\ worth\ \$1050|kubb\ credit\ benefit\ up\ to\ \$1050|kubb\ credit\ benefits\ up\ to\ \$1050|kubb\ credit\ benefit\ \$1050|kubb\ credit\ benefits\ \$1050|\$1050\ kubb\ credit\ benefit|\$1050\ kubb\ credit\ benefits|up\ to\ \$1050\ kubb\ credit\ benefit|up\ to\ \$1050\ kubb\ credit\ benefits|kubb\ credit\ benefit\ for\ dogs|kubb\ credit\ benefits\ for\ dogs|kubb\ credit\ benefit\ for\ cats|kubb\ credit\ benefits\ for\ cats|kubb\ credit\ benefit\ for\ pet\ owners|kubb\ credit\ benefits\ for\ pet\ owners|kubb\ credit\ benefit\ \(dogs\)|kubb\ credit\ benefits\ \(dogs\)|kubb\ credit\ benefit\ \(cats\)|kubb\ credit\ benefits\ \(cats\)|kubb\ credit\ benefit\ 3x\ a\ month|kubb\ credit\ benefits\ 3x\ a\ month|kubb\ credit\ benefit\ 3x\ per\ month|kubb\ credit\ benefits\ 3x\ per\ month|kubb\ credit\ benefit\ 3x\ monthly|kubb\ credit\ benefits\ 3x\ monthly|kubb\ credit\ benefit\ twice\ per\ month|kubb\ credit\ benefits\ twice\ per\ month|kubb\ credit\ benefit\ once\ per\ month|kubb\ credit\ benefits\ once\ per\ month)[.!)]?$/.test(x));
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
