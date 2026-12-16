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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:semba\ voucher\ benefit|semba\ voucher\ benefit\ program|semba\ voucher\ provided\ benefit|semba\ voucher\ allowance\ benefit|semba\ voucher\ stipend\ benefit|semba\ voucher\ coverage\ benefit|semba\ voucher\ perk\ benefit\ program|semba\ voucher\ access\ benefit\ program|semba\ voucher\ benefit\ provided|employee\ semba\ voucher\ benefit|semba\ voucher\ benefit\ program\ provided|semba\ voucher\ benefits|semba\ voucher\ benefit\ included|semba\ voucher\ benefit\ package|includes\ semba\ voucher\ benefit|free\ semba\ voucher\ benefit|semba\ voucher\ benefit\-program|semba\-voucher\ benefit\-program|semba\ voucher\ benefit\ plan|semba\ voucher\ benefit\ offered|semba\ voucher\ benefits\ program|semba\ voucher\-benefit|semba\-voucher\ benefit|semba\-voucher\-benefit|semba\ voucher\-benefit\ program|semba\ voucher\ benefits\ package|employee\ semba\ voucher\ benefits|semba\ voucher\ benefits\ included|semba\-voucher\ benefits|semba\ voucher\ benefits\ plan|semba\ voucher\ benefits\ offered|includes\ semba\ voucher\ benefits|free\ semba\ voucher\ benefits|a\ semba\ voucher\ benefit|the\ semba\ voucher\ benefit|\(semba\ voucher\ benefit\)|semba\ voucher\ benefit\?|semba\ voucher\ benefit:|semba\ voucher\ benefits\ program\ provided|semba–voucher\ benefit|a\ semba\ voucher\ benefits|the\ semba\ voucher\ benefits|free\ semba\ voucher\ benefits\ program|includes\ semba\ voucher\ benefit\ program|free\ semba\ voucher\ benefit\ program|semba\ voucher\ benefit\ available|semba\ voucher\ benefits\ available|employee\ semba\ voucher\ benefits\ program|our\ semba\ voucher\ benefit|with\ semba\ voucher\ benefit|semba\ voucher–benefit|semba\ voucher\ benefit\ for\ employees|semba\ voucher\ benefits\ for\ employees|semba\ voucher\ benefit\ for\ all\ employees|semba\ voucher\ benefits\ for\ all\ employees|semba\ voucher\ benefit\ for\ staff|semba\ voucher\ benefits\ for\ staff|semba\ voucher\ benefit\ for\ all\ staff|semba\ voucher\ benefits\ for\ all\ staff|semba—voucher\ benefit|semba\ voucher—benefit|semba—voucher\ benefits|semba\ voucher—benefits|semba–voucher\ benefits|semba\ voucher–benefits|semba\ voucher\-benefits|semba\-voucher\-benefits|semba\ voucher\-benefits\ program|semba\-voucher\ benefits\ program|semba\-voucher\ benefit\ program|semba\-voucher\ benefit\ plan|semba\-voucher\ benefits\ plan|semba\ voucher\ benefit\ programs|semba\ voucher\ benefits\ programs|semba\ voucher\ benefits\-program|semba–voucher\ benefit\ program|semba—voucher\ benefit\ program|a\ semba\ voucher\ benefit\ program|the\ semba\ voucher\ benefit\ program|a\ semba\ voucher\ benefits\ program|semba–voucher–benefit|semba–voucher–benefits|semba—voucher—benefit|semba\ voucher\ benefit\ for\ team|semba\ voucher\ benefits\ for\ team|semba\ voucher\ benefit\ for\ the\ team|semba\ voucher\ benefits\ for\ the\ team|including\ semba\ voucher\ benefit|including\ semba\ voucher\ benefits|includes\ a\ semba\ voucher\ benefit|includes\ the\ semba\ voucher\ benefit|including\ a\ semba\ voucher\ benefit|including\ the\ semba\ voucher\ benefit|your\ semba\ voucher\ benefit|semba\ voucher\ benefit\ packages|semba\ voucher\ benefit\ plans|semba\ voucher\ benefits\ packages|semba\ voucher\ benefits\ plans|semba\ voucher\ benefit\ for\ everyone|semba\ voucher\ benefits\ for\ everyone|semba\ voucher\ benefit\ for\ members|semba\ voucher\ benefit\ for\ workers|semba—voucher—benefits|semba\ voucher\ benefit\ for\ team\ members|semba\ voucher\ benefits\ for\ team\ members|semba\ voucher\ benefit\ for\ colleagues|semba\ voucher\ benefits\ for\ colleagues|semba\ voucher\ benefit\ for\ teammates|semba\ voucher\ benefits\ for\ teammates|semba\ voucher\ benefits\ for\ workers|semba\ voucher\ benefit\ for\ all\ workers|semba\ voucher\ benefit\ for\ personnel|semba\ voucher\ benefits\ for\ personnel|semba\ voucher\ benefits\ for\ all\ workers|semba\ voucher\ benefit\ for\ all\ colleagues|semba\ voucher\ benefit\ for\ all\ teammates|semba\ voucher\ benefits\ for\ all\ teammates|semba\ voucher\ benefit\ for\ all\ personnel|semba\ voucher\ benefits\ for\ all\ personnel|semba\ voucher\ benefits\ for\ all\ members|semba\ voucher\ benefit\ for\ all\ members|semba\ voucher\ benefit\ program\ for\ employees|semba\ voucher\ benefits\ program\ for\ employees|semba\ voucher\ benefit\ plan\ for\ staff|semba\ voucher\ benefits\ plan\ for\ staff|semba\ voucher\ benefit\ program\ for\ staff|semba\ voucher\ benefit\ plan\ for\ employees|semba\ voucher\ benefits\ program\ for\ staff|semba\ voucher\ benefits\ plan\ for\ employees|semba\ voucher\ benefit\ for\ our\ staff|semba\ voucher\ benefits\ for\ our\ staff|semba\ voucher\ benefit\ for\ our\ team|semba\ voucher\ benefits\ for\ our\ team|semba\ voucher\ benefit\ for\ our\ employees|employee\ semba\ voucher\ benefit\ program|employee\ semba\ voucher\ benefit\ plan|employees\ semba\ voucher\ benefit\ program|staff\ semba\ voucher\ benefit\ program|monthly\ semba\ voucher\ benefit|monthly\ semba\ voucher\ benefits|monthly\ semba\ voucher\ benefit\ program|monthly\ semba\ voucher\ benefits\ program|monthly\ semba\ voucher\ benefit\ plan|monthly\ semba\ voucher\ benefits\ plan|free\ semba\ voucher\ benefit\ plan|free\ semba\ voucher\ benefits\ plan|semba\ voucher\ benefit\ plan\ provided|semba\ voucher\ benefits\ plan\ provided|semba\ voucher\ benefit\ package\ provided|our\ semba\ voucher\ benefits|semba\-voucher\ benefit\ for\ staff|semba\-voucher\ benefits\ for\ staff|semba\-voucher\ benefit\ for\ employees|semba\-voucher\ benefit\ for\ team|semba\-voucher\ benefit\ for\ all\ employees|semba\-voucher\ benefit\ for\ all\ staff|semba\ voucher\ benefit\ for\ contractors|semba\ voucher\ benefits\ for\ contractors|semba\ voucher\ benefit\ scheme|semba\ voucher\ benefits\ scheme|a\ semba\-voucher\-benefit|a\ semba\-voucher\ benefit|a\ semba\ voucher\-benefit|the\ semba\-voucher\-benefit|the\ semba\-voucher\ benefits|the\ semba\ voucher\-benefits|the\ semba\-voucher\-benefits|semba\-voucher\ benefits\ programs|semba\-voucher\-benefits\ programs|semba\ voucher\-benefits\ programs|annual\ semba\ voucher\ benefit|annual\ semba\ voucher\ benefits|annual\ semba\ voucher\ benefit\ program|annual\ semba\ voucher\ benefit\ plan|semba\ voucher\ benefit\ for\ interns|semba\ voucher\ benefits\ for\ interns|semba\ voucher\ benefit\ program\ for\ interns|generous\ semba\ voucher\ benefit|generous\ semba\ voucher\ benefits|semba\ voucher\ benefit\ for\ you|semba\ voucher\ benefits\ for\ you|with\ a\ semba\ voucher\ benefit|with\ a\ semba\ voucher\ benefits|semba\ voucher\ benefit\ program\ for\ team|semba\ voucher\ benefits\ program\ for\ team|semba\ voucher\ benefit\ plan\ for\ team|semba\ voucher\ benefits\ plan\ for\ team|semba\ voucher\ benefit\ program\ for\ the\ team|semba\ voucher\ benefit\ plan\ for\ the\ team|semba\ voucher\ benefit\ program\ for\ our\ team|semba\ voucher\ benefit\ plan\ for\ our\ team|semba\ voucher\ benefit\ package\ for\ team|semba\ voucher\ benefits\ package\ for\ team|semba\ voucher\ benefit\ programs\ for\ team|semba\ voucher\ benefit\ plans\ for\ team|semba\ voucher\ benefit\ for\ new\ hires|semba\ voucher\ benefits\ for\ new\ hires|semba\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ semba\ voucher\ benefit|quarterly\ semba\ voucher\ benefits|quarterly\ semba\ voucher\ benefit\ program|quarterly\ semba\ voucher\ benefit\ plan|semba\ vouchers\ benefit|semba\ vouchers\ benefits|semba\ voucher\ benefit\ monthly|semba\ voucher\ benefits\ monthly|wellness\ semba\ voucher\ benefit|semba\ voucher\ benefit\.\.\.|semba\ voucher\ benefit\ program\ for\ all\ employees|semba\ voucher\ benefit\ plan\ for\ all\ staff|semba\ voucher\ benefit\ package\ for\ employees|semba\ voucher\ benefit\ program\ for\ contractors|semba\ voucher\ benefit\ scheme\ for\ employees|semba\ voucher\ benefit\ for\ all\ team\ members|semba\ voucher\ benefit\ available\ for\ employees|semba\ voucher\ benefit\ included\ for\ staff|semba\ voucher\ benefit\ stipend|semba\ voucher\ benefit\ of\ \$100|semba\ voucher\ benefits\ program\ for\ all\ employees|semba\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ semba\ voucher\ benefit|free\ monthly\ semba\ voucher\ benefits|monthly\ free\ semba\ voucher\ benefit|free\ weekly\ semba\ voucher\ benefit|free\ annual\ semba\ voucher\ benefit|free\ quarterly\ semba\ voucher\ benefit|weekly\ semba\ voucher\ benefit|weekly\ semba\ voucher\ benefits|daily\ semba\ voucher\ benefit|daily\ semba\ voucher\ benefits|generous\ semba\ voucher\ benefit\ program|generous\ semba\ voucher\ benefits\ program|generous\ semba\ voucher\ benefit\ plan|generous\ semba\ voucher\ benefit\ package|monthly\ semba\ voucher\ benefit\ package|monthly\ semba\ voucher\ benefits\ package|annual\ semba\ voucher\ benefit\ package|quarterly\ semba\ voucher\ benefit\ package|weekly\ semba\ voucher\ benefit\ package|monthly\ semba\ voucher\ stipend\ benefit|semba\ voucher\ benefit\ entitlement|semba\ voucher\ benefits\ entitlement|semba\ voucher\ benefit\ offer|semba\ voucher\ benefits\ offer|semba\ voucher\ benefit\ perk|semba\ voucher\ benefits\ perk|semba\ voucher\ benefit\ available\ for\ staff|semba\ voucher\ benefit\ \(included\)|semba\ voucher\ benefits\ \(included\)|free\ semba\ voucher\ benefit\ for\ staff|free\ semba\ voucher\ benefits\ for\ staff|free\ semba\ voucher\ benefit\ for\ employees|free\ semba\ voucher\ benefits\ for\ employees|free\ semba\ voucher\ benefit\ for\ team|free\ semba\ voucher\ benefit\ for\ all\ staff|free\ semba\ voucher\ benefit\ for\ our\ staff|free\ semba\ voucher\ benefit\ for\ our\ team|our\ semba\ voucher\ benefit\ program|our\ semba\ voucher\ benefits\ program|our\ semba\ voucher\ benefit\ plan|our\ semba\ voucher\ benefits\ plan|our\ semba\ voucher\ benefit\ package|our\ semba\ voucher\ benefits\ package|your\ semba\ voucher\ benefit\ program|your\ semba\ voucher\ benefit\ plan|semba\ voucher\ benefit\ for\ remote\ staff|semba\ voucher\ benefits\ for\ remote\ staff|semba\ voucher\ benefit\ for\ remote\ employees|semba\ voucher\ benefits\ for\ remote\ employees|semba\ voucher\ benefit\ for\ remote\ team|semba\ voucher\ benefit\ for\ remote\ workers|semba\ voucher\ benefit\ for\ remote\ team\ members|remote\ semba\ voucher\ benefit|remote\ semba\ voucher\ benefits|remote\ semba\ voucher\ benefit\ program|semba\ voucher\ benefit\ for\ hybrid\ staff|semba\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ semba\ voucher\ benefit|semba\ voucher\ benefit\ for\ on\-site\ staff|staff\ semba\ voucher\ benefit|staff\ semba\ voucher\ benefits|semba\ voucher\ benefit\ schemes|semba\ voucher\ benefits\ schemes|semba\ voucher\ benefit\ of\ \$50|semba\ voucher\ benefits\ of\ \$50|semba\ voucher\ benefit\ of\ \$25|semba\ voucher\ benefit\ of\ \$200|monthly\ free\ semba\ voucher\ benefits|free\ monthly\ semba\ voucher\ benefit\ program|with\ semba\ voucher\ benefits|with\ the\ semba\ voucher\ benefit|with\ the\ semba\ voucher\ benefits|our\ semba\ voucher\ benefit\ for\ staff|our\ semba\ voucher\ benefits\ for\ staff|our\ semba\ voucher\ benefit\ for\ employees|our\ semba\ voucher\ benefit\ for\ team|your\ semba\ voucher\ benefit\ for\ staff|semba\ voucher\ benefits\ provided|semba\ voucher\ benefit\ provided\ for\ staff|weekly\ semba\ voucher\ benefit\ program|weekly\ semba\ voucher\ benefits\ program|weekly\ semba\ voucher\ benefit\ plan|daily\ semba\ voucher\ benefit\ program|semba\ voucher\ benefit\ for\ part\-timers|semba\ voucher\ benefits\ for\ part\-timers|semba\ voucher\ benefit\ for\ part\-time\ staff|semba\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ semba\ voucher\ benefit|complimentary\ semba\ voucher\ benefits|semba\ voucher\ benefit\ for\ vendors|semba\ voucher\ benefits\ for\ vendors|semba\ voucher\ benefit\ onsite|semba\ voucher\ benefits\ onsite|semba\ voucher\ benefit\ on\-site|semba\ voucher\ benefit\ for\ seasonal\ staff|semba\ voucher\ benefits\ for\ seasonal\ staff|semba\ voucher\ benefit\ for\ temporary\ staff|semba\ voucher\ benefits\ for\ temporary\ staff|semba\ voucher\ benefit\ for\ contract\ staff|semba\ voucher\ benefits\ for\ contract\ staff|semba\ voucher\ benefits\ for\ on\-site\ staff|semba\ voucher\ benefits\ for\ on\-site\ employees|semba\ voucher\ benefits\ for\ hybrid\ staff|semba\ voucher\ benefits\ for\ hybrid\ employees|semba\ voucher\ benefit\ for\ hybrid\ team|semba\ voucher\ benefits\ for\ hybrid\ team|semba\ voucher\ benefits\ for\ remote\ workers|semba\ voucher\ benefit\ for\ on\-site\ team|semba\ voucher\ benefits\ for\ on\-site\ team|semba\ voucher\ benefit\ for\ on\-site\ workers|semba\ voucher\ benefits\ for\ on\-site\ workers|semba\ voucher\ benefit\ included\ for\ everyone|semba\ voucher\ benefits\ included\ for\ everyone|semba\ voucher\ benefit\ \(free\)|semba\ voucher\ benefits\ \(free\)|semba\ voucher\ benefit\ for\ seasonal\ employees|semba\ voucher\ benefit\ for\ temporary\ employees|seasonal\ semba\ voucher\ benefit|temporary\ semba\ voucher\ benefit|semba\ voucher\ benefit\ for\ seasonal\ workers|semba\ voucher\ benefits\ for\ seasonal\ workers|semba\ voucher\ benefit\ for\ contract\ workers|semba\ voucher\ benefits\ for\ contract\ workers|semba\ voucher\ benefit\ for\ hybrid\ workers|semba\ voucher\ benefits\ for\ hybrid\ workers|semba\ voucher\ benefit\ options|semba\ voucher\ benefits\ options|semba\ voucher\ benefit\ option|semba\ voucher\ benefit\ for\ volunteers|semba\ voucher\ benefits\ for\ volunteers|semba\ voucher\ benefits\?|semba\ voucher\ benefits:|semba\ voucher\ benefits\.|semba\ voucher\ benefits!|semba\ voucher\ benefits\)|semba\ voucher\ benefit\ included\ for\ all|employees\ semba\ voucher\ benefit|employees\ semba\ voucher\ benefits|a\ semba\ voucher\ benefit\ for\ employees|a\ semba\ voucher\ benefit\ for\ staff|the\ semba\ voucher\ benefit\ for\ employees|the\ semba\ voucher\ benefit\ for\ staff|semba\ voucher\ benefit\ for\ the\ whole\ team|semba\ voucher\ benefits\ for\ the\ whole\ team|semba\ voucher\ benefit\ for\ everybody|semba\ voucher\ benefits\ for\ everybody|paid\ semba\ voucher\ benefit|paid\ semba\ voucher\ benefits|semba\ voucher\ benefit\ reimbursement|semba\ voucher\ benefits\ reimbursement|semba\ voucher\ benefit\ for\ new\ staff|semba\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ semba\ voucher\ benefit|includes\ generous\ semba\ voucher\ benefit|semba\ voucher\ benefit\ for\ new\ employees|semba\ voucher\ benefits\ for\ new\ employees|semba\ voucher\ benefit\ for\ all|semba\ voucher\ benefits\ for\ all|semba\ voucher\ benefit\ for\ the\ staff|semba\ voucher\ benefits\ for\ the\ staff|semba\ voucher\ benefit\ for\ the\ employees|semba\ voucher\ benefits\ for\ the\ employees|semba\ voucher\ benefit\ for\ people|semba\ voucher\ benefits\ for\ people|semba\ voucher\ benefit\ for\ the\ office|semba\ voucher\ benefits\ for\ the\ office|offers\ semba\ voucher\ benefit|offers\ semba\ voucher\ benefits|semba\ voucher\ benefit\ at\ no\ cost|semba\ voucher\ benefits\ at\ no\ cost|semba\ voucher\ benefit\ annually|semba\ voucher\ benefits\ annually|semba\ voucher\ benefit\ yearly|semba\ voucher\ benefits\ yearly|semba\ voucher\ benefit\ for\ staff\ members|semba\ voucher\ benefits\ for\ staff\ members|semba\ voucher\ benefit\ of\ \$75|semba\ voucher\ benefit\ of\ \$150|semba\ voucher\ benefit\ of\ \$1000|yearly\ semba\ voucher\ benefit|yearly\ semba\ voucher\ benefits|we\ offer\ a\ semba\ voucher\ benefit|we\ offer\ semba\ voucher\ benefit|semba\ voucher\ benefit\ applies|semba\ voucher\ benefits\ apply|semba\ voucher\ benefit\ eligibility|semba\ voucher\ benefits\ eligibility|semba\ voucher\ benefit\ for\ freelancers|semba\ voucher\ benefits\ for\ freelancers|semba\ voucher\ benefit\ for\ gig\ workers|semba\ voucher\ benefit\ for\ shift\ workers|semba\ voucher\ benefit\ for\ night\ staff|semba\ voucher\ benefit\ for\ weekend\ staff|semba\ voucher\ benefit\ for\ hourly\ staff|semba\ voucher\ benefit\ for\ managers|semba\ voucher\ benefit\ for\ directors|semba\ voucher\ benefit\ for\ drivers|semba\ voucher\ benefit\ for\ nurses|semba\ voucher\ benefit\ for\ trainees|semba\ voucher\ benefit\ for\ part\-time\ workers|semba\ voucher\ benefits\ for\ part\-time\ workers|semba\ voucher\ benefit\ for\ full\-time\ workers|semba\ voucher\ benefits\ for\ full\-time\ workers|semba\ voucher\ benefit\ for\ our\ contractors|semba\ voucher\ benefits\ for\ our\ contractors|semba\ voucher\ benefit\ of\ \$250|semba\ voucher\ benefit\ of\ \$300|semba\ voucher\ benefit\ worth\ \$100|semba\ voucher\ benefit\ worth\ \$500|semba\ voucher\ benefit\ up\ to\ \$100|semba\ voucher\ benefits\ up\ to\ \$100|semba\ voucher\ benefit\ \(monthly\)|semba\ voucher\ benefits\ \(monthly\)|semba\ voucher\ benefit\ \(remote\)|semba\ voucher\ benefit\ \(for\ employees\)|semba\ voucher\ benefit\ subsidy|semba\ voucher\ benefit\ discount|semba\ voucher\ benefit\ voucher|subsidized\ semba\ voucher\ benefit|subsidized\ semba\ voucher\ benefits|company\ semba\ voucher\ benefit|company\ semba\ voucher\ benefits|semba\ voucher\ benefit\ –\ program|semba\ voucher\ benefit\ –\ included|semba\ voucher\ benefit!!|semba\ voucher\ benefits!!|semba\ voucher\ benefit!\?|semba\ voucher\ benefit\ for\ students|semba\ voucher\ benefits\ for\ students|semba\ voucher\ benefit\ for\ learners|semba\ voucher\ benefits\ for\ learners|semba\ voucher\ benefit\ for\ pupils|semba\ voucher\ benefit\ for\ teachers|semba\ voucher\ benefit\ for\ parents|semba\ voucher\ benefit\ for\ graduates|semba\ voucher\ benefit\ for\ alumni|semba\ voucher\ benefit\ for\ a\ student|student\ semba\ voucher\ benefit|student\ semba\ voucher\ benefits|semba\ voucher\ benefit\ credit|semba\ voucher\ benefits\ credit|semba\ voucher\ benefit\ credits|semba\ voucher\ benefit\ worth\ \$250|semba\ voucher\ benefits\ worth\ \$250|semba\ voucher\ benefit\ worth\ \$50|semba\ voucher\ benefit\ worth\ \$200|semba\ voucher\ benefit\ worth\ \$75|semba\ voucher\ benefit\ worth\ \$150|semba\ voucher\ benefit\ of\ \$500|semba\ voucher\ benefits\ of\ \$500|semba\ voucher\ benefit\ up\ to\ \$250|semba\ voucher\ benefits\ up\ to\ \$250|semba\ voucher\ benefit\ allowance|semba\ voucher\ benefits\ allowance|semba\ voucher\ benefit\ cashback|semba\ voucher\ benefit\ rebate|semba\ voucher\ benefit\ refund|semba\ voucher\ benefit\-programs|semba\ voucher\ benefits\-programs|semba\ voucher\ benefit\-plans|semba\ voucher\ benefit\-packages|semba\ voucher\ benefit–program|semba\ voucher\ benefit–programs|semba\ voucher\ benefit–plan|semba\ voucher\ benefit–plans|semba\ voucher\ benefit–package|semba\ voucher\ benefit–packages|semba\ voucher\ benefits–program|semba\ voucher\ benefits–programs|semba\ voucher\ benefit—program|semba\ voucher\ benefit—programs|semba\ voucher\ benefit—plan|semba\ voucher\ benefit—package|semba\ voucher\ benefit\ \(staff\)|semba\ voucher\ benefits\ \(staff\)|semba\ voucher\ benefit\ \(employees\)|semba\ voucher\ benefit\ \(team\)|semba\ voucher\ benefit\ \(all\ staff\)|semba\ voucher\ benefit\ \(everyone\)|semba\ voucher\ benefit\ \(for\ staff\)|no\ semba\ voucher\ benefit|no\ semba\ voucher\ benefits|semba\ voucher\ benefit\ policy|semba\ voucher\ benefits\ policy|semba\ voucher\ benefit\ policies|semba\ voucher\ benefits–plan|semba\ voucher\ benefits–plans|semba\ voucher\ benefits–package|semba\ voucher\ benefits–packages|semba\ voucher\ benefits—program|semba\ voucher\ benefits—programs|semba\ voucher\ benefits—plan|semba\ voucher\ benefits—plans|semba\ voucher\ benefits—package|semba\ voucher\ benefits—packages|semba\ voucher\ benefit—plans|semba\ voucher\ benefit—packages|semba\ voucher\ benefit\-perk|semba\ voucher\ benefit\-perks|semba\ voucher\ benefits\-perk|semba\ voucher\ benefit\-scheme|semba\ voucher\ benefit\-schemes|semba\ voucher\ benefit\-option|semba\ voucher\ benefit\-options|semba\ voucher\ benefit\-policy|semba\ voucher\ benefit\-policies|semba\ voucher\ benefit\-entitlement|semba\ voucher\ benefit\-reimbursement|semba\ voucher\ benefit\-stipend|semba\ voucher\ benefit\-allowance|a\ semba\ voucher\ benefit\ plan|a\ semba\ voucher\ benefit\ plans|a\ semba\ voucher\ benefit\ package|a\ semba\ voucher\ benefit\ packages|a\ semba\ voucher\ benefits\ plan|a\ semba\ voucher\ benefits\ package|a\ semba\ voucher\ benefit\ perk|a\ semba\ voucher\ benefit\ scheme|a\ semba\ voucher\ benefit\ policy|the\ semba\ voucher\ benefit\ plan|the\ semba\ voucher\ benefit\ package|the\ semba\ voucher\ benefits\ plan|the\ semba\ voucher\ benefits\ package|the\ semba\ voucher\ benefit\ perk|the\ semba\ voucher\ benefit\ scheme|semba\ voucher\ benefit\ today|semba\ voucher\ benefits\ today|semba\ voucher\ benefit\ now|semba\ voucher\ benefits\ now|semba\ voucher\ benefit\ plan\ today|semba\ voucher\ benefit\ program\ today|semba\ voucher\ benefit\ of\ \$400|semba\ voucher\ benefits\ of\ \$400|semba\ voucher\ benefit\ worth\ \$400|semba\ voucher\ benefits\ worth\ \$400|semba\ voucher\ benefit\ up\ to\ \$400|semba\ voucher\ benefits\ up\ to\ \$400|semba\ voucher\ benefit\ of\ \$600|semba\ voucher\ benefits\ of\ \$600|semba\ voucher\ benefit\ worth\ \$600|semba\ voucher\ benefits\ worth\ \$600|semba\ voucher\ benefit\ up\ to\ \$600|semba\ voucher\ benefits\ up\ to\ \$600|semba\ voucher\ benefit\ of\ \$800|semba\ voucher\ benefits\ of\ \$800|semba\ voucher\ benefit\ worth\ \$800|semba\ voucher\ benefits\ worth\ \$800|semba\ voucher\ benefit\ up\ to\ \$800|semba\ voucher\ benefits\ up\ to\ \$800|semba\ voucher\ benefit\ for\ dads|semba\ voucher\ benefits\ for\ dads|semba\ voucher\ benefit\ for\ fathers|semba\ voucher\ benefits\ for\ fathers|semba\ voucher\ benefits\ for\ parents|semba\ voucher\ benefit\ for\ crew|semba\ voucher\ benefits\ for\ crew|semba\ voucher\ benefit\ for\ aides|semba\ voucher\ benefits\ for\ aides|semba\ voucher\ benefit\ for\ temps|semba\ voucher\ benefits\ for\ temps|semba\ voucher\ benefit\ for\ helpers|semba\ voucher\ benefits\ for\ helpers|semba\ voucher\ benefit\ for\ apprentices|semba\ voucher\ benefits\ for\ apprentices|semba\ voucher\ benefit\ for\ applicants|semba\ voucher\ benefits\ for\ applicants|semba\ voucher\ benefit\ for\ candidates|semba\ voucher\ benefits\ for\ candidates|semba\ voucher\ benefit\ for\ executives|semba\ voucher\ benefits\ for\ executives|semba\ voucher\ benefit\ bonus|semba\ voucher\ benefits\ bonus|semba\ voucher\ benefit\ grant|semba\ voucher\ benefits\ grant|semba\ voucher\ benefit\ points|semba\ voucher\ benefits\ points|semba\ voucher\ benefit\ reward|semba\ voucher\ benefits\ reward|semba\ voucher\ benefit\ coverage|semba\ voucher\ benefits\ coverage|semba\ voucher\ benefit\ fund|semba\ voucher\ benefits\ fund|semba\ voucher\ benefit\ support|semba\ voucher\ benefits\ support|additional\ semba\ voucher\ benefit|additional\ semba\ voucher\ benefits|extra\ semba\ voucher\ benefit|extra\ semba\ voucher\ benefits|semba\ voucher\ benefit\ \$400|semba\ voucher\ benefits\ \$400|semba\ voucher\ benefit\ \$600|semba\ voucher\ benefits\ \$600|semba\ voucher\ benefit\ \$800|semba\ voucher\ benefits\ \$800|semba\ voucher\ benefit\ \$900|semba\ voucher\ benefits\ \$900|semba\ voucher\ benefit\ of\ \$900|semba\ voucher\ benefits\ of\ \$900|semba\ voucher\ benefit\ worth\ \$900|semba\ voucher\ benefits\ worth\ \$900|semba\ voucher\ benefit\ up\ to\ \$900|semba\ voucher\ benefits\ up\ to\ \$900|semba\ voucher\ benefit\ for\ moms|semba\ voucher\ benefits\ for\ moms|semba\ voucher\ benefit\ for\ mothers|semba\ voucher\ benefits\ for\ mothers|semba\ voucher\ benefit\ for\ kids|semba\ voucher\ benefits\ for\ kids|semba\ voucher\ benefit\ for\ children|semba\ voucher\ benefits\ for\ children|semba\ voucher\ benefit\ for\ seniors|semba\ voucher\ benefits\ for\ seniors|semba\ voucher\ benefit\ for\ retirees|semba\ voucher\ benefits\ for\ retirees|semba\ voucher\ benefit\ for\ veterans|semba\ voucher\ benefits\ for\ veterans|semba\ voucher\ benefit\ for\ spouses|semba\ voucher\ benefits\ for\ spouses|semba\ voucher\ benefit\ for\ partners|semba\ voucher\ benefits\ for\ partners|semba\ voucher\ benefit\ for\ families|semba\ voucher\ benefits\ for\ families|semba\ voucher\ benefit\ for\ dependents|semba\ voucher\ benefits\ for\ dependents|semba\ voucher\ benefit\ card|semba\ voucher\ benefits\ card|semba\ voucher\ benefit\ pass|semba\ voucher\ benefits\ pass|semba\ voucher\ benefit\ access|semba\ voucher\ benefits\ access|semba\ voucher\ benefit\ entry|semba\ voucher\ benefits\ entry|semba\ voucher\ benefit\ \$1000|semba\ voucher\ benefits\ \$1000|semba\ voucher\ benefit\ worth\ \$1000|semba\ voucher\ benefits\ worth\ \$1000|semba\ voucher\ benefit\ up\ to\ \$1000|semba\ voucher\ benefits\ up\ to\ \$1000|semba\ voucher\ benefit\ \$125|semba\ voucher\ benefits\ \$125|semba\ voucher\ benefit\ \$175|semba\ voucher\ benefits\ \$175|semba\ voucher\ benefit\ for\ grandparents|semba\ voucher\ benefits\ for\ grandparents|semba\ voucher\ benefit\ for\ toddlers|semba\ voucher\ benefits\ for\ toddlers|semba\ voucher\ benefit\ for\ infants|semba\ voucher\ benefits\ for\ infants|semba\ voucher\ benefit\ for\ babies|semba\ voucher\ benefits\ for\ babies|semba\ voucher\ benefit\ for\ teens|semba\ voucher\ benefits\ for\ teens|semba\ voucher\ benefit\ for\ teenagers|semba\ voucher\ benefits\ for\ teenagers|semba\ voucher\ benefit\ for\ adults|semba\ voucher\ benefits\ for\ adults|semba\ voucher\ benefit\ for\ women|semba\ voucher\ benefits\ for\ women|semba\ voucher\ benefit\ for\ men|semba\ voucher\ benefits\ for\ men|semba\ voucher\ benefit\ for\ girls|semba\ voucher\ benefits\ for\ girls|semba\ voucher\ benefit\ for\ boys|semba\ voucher\ benefits\ for\ boys|semba\ voucher\ benefit\ ticket|semba\ voucher\ benefits\ ticket|semba\ voucher\ benefits\ voucher|semba\ voucher\ benefit\ membership|semba\ voucher\ benefits\ membership|semba\ voucher\ benefit\ subscription|semba\ voucher\ benefits\ subscription|semba\ voucher\ benefit\ \$1500|semba\ voucher\ benefits\ \$1500|semba\ voucher\ benefit\ worth\ \$1500|semba\ voucher\ benefits\ worth\ \$1500|semba\ voucher\ benefit\ up\ to\ \$1500|semba\ voucher\ benefits\ up\ to\ \$1500|semba\ voucher\ benefit\ \$225|semba\ voucher\ benefits\ \$225|semba\ voucher\ benefit\ \$275|semba\ voucher\ benefits\ \$275|semba\ voucher\ benefit\ is\ included|semba\ voucher\ benefits\ are\ included|semba\ voucher\ benefit\ is\ provided|semba\ voucher\ benefits\ are\ provided|semba\ voucher\ benefit\ \-\ included|semba\ voucher\ benefits\ \-\ included|semba\ voucher\ benefit\ \-\ provided|semba\ voucher\ benefits\ \-\ provided|a\ monthly\ semba\ voucher\ benefit|a\ monthly\ semba\ voucher\ benefits|the\ monthly\ semba\ voucher\ benefit|semba\ voucher\ benefit\ per\ month|semba\ voucher\ benefits\ per\ month|semba\ voucher\ benefit\ per\ year|semba\ voucher\ benefits\ per\ year|semba\ voucher\ benefit\ \(worth\ \$100\)|semba\ voucher\ benefits\ \(worth\ \$100\)|semba\ voucher\ benefit\ \&\ more|semba\ voucher\ benefits\ \&\ more|semba\ voucher\ benefit\ from\ day\ one|semba\ voucher\ benefits\ from\ day\ one|semba\ voucher\ benefit\ for\ every\ employee|semba\ voucher\ benefits\ for\ every\ employee|semba\ voucher\ benefit\ for\ each\ employee|semba\ voucher\ benefits\ for\ each\ employee|semba\ voucher\ benefit\ for\ every\ worker|semba\ voucher\ benefits\ for\ every\ worker|semba\ voucher\ benefit\ for\ each\ worker|semba\ voucher\ benefits\ for\ each\ worker|semba\ voucher\ benefit\ for\ employee|semba\ voucher\ benefits\ for\ employee|semba\ voucher\ benefit\ for\ worker|semba\ voucher\ benefits\ for\ worker|semba\ voucher\ benefit\ for\ all\ the\ staff|semba\ voucher\ benefits\ for\ all\ the\ staff|semba\ voucher\ benefit\ for\ all\ the\ employees|semba\ voucher\ benefits\ for\ all\ the\ employees|semba\ voucher\ benefit\ perks|semba\ voucher\ benefits\ perks|semba\ voucher\ benefit\ weekly|semba\ voucher\ benefits\ weekly|semba\ voucher\ benefit\ \$700|semba\ voucher\ benefits\ \$700|semba\ voucher\ benefit\ \$500|semba\ voucher\ benefits\ \$500|semba\ voucher\ benefit\ worth\ \$950|semba\ voucher\ benefits\ worth\ \$950|semba\ voucher\ benefit\ worth\ \$700|semba\ voucher\ benefits\ worth\ \$700|semba\ voucher\ benefit\ up\ to\ \$700|semba\ voucher\ benefits\ up\ to\ \$700|semba\ voucher\ benefit\ for\ sons|semba\ voucher\ benefits\ for\ sons|semba\ voucher\ benefit\ for\ daughters|semba\ voucher\ benefits\ for\ daughters|semba\ voucher\ benefit\ for\ siblings|semba\ voucher\ benefits\ for\ siblings|semba\ voucher\ benefit\ for\ brothers|semba\ voucher\ benefits\ for\ brothers|semba\ voucher\ benefit\ for\ sisters|semba\ voucher\ benefits\ for\ sisters|semba\ voucher\ benefit\ for\ husbands|semba\ voucher\ benefits\ for\ husbands|semba\ voucher\ benefit\ for\ wives|semba\ voucher\ benefits\ for\ wives|semba\ voucher\ benefit\ for\ grandchildren|semba\ voucher\ benefits\ for\ grandchildren|semba\ voucher\ benefit\ for\ nieces|semba\ voucher\ benefits\ for\ nieces|semba\ voucher\ benefit\ for\ nephews|semba\ voucher\ benefits\ for\ nephews|semba\ voucher\ benefit\ for\ uncles|semba\ voucher\ benefits\ for\ uncles|semba\ voucher\ benefit\ for\ aunts|semba\ voucher\ benefits\ for\ aunts|semba\ voucher\ benefit\ for\ cousins|semba\ voucher\ benefits\ for\ cousins|semba\ voucher\ benefit\ wallet|semba\ voucher\ benefits\ wallet|semba\ voucher\ benefit\ gift|semba\ voucher\ benefits\ gift|semba\ voucher\ benefit\ coupon|semba\ voucher\ benefits\ coupon|semba\ voucher\ benefit\ deal|semba\ voucher\ benefits\ deal|semba\ voucher\ benefit\ credit\ card|semba\ voucher\ benefits\ credit\ card|semba\ voucher\ benefit\ gift\ card|semba\ voucher\ benefits\ gift\ card|semba\ voucher\ benefit\ \$2000|semba\ voucher\ benefits\ \$2000|semba\ voucher\ benefit\ worth\ \$2000|semba\ voucher\ benefits\ worth\ \$2000|semba\ voucher\ benefit\ up\ to\ \$2000|semba\ voucher\ benefits\ up\ to\ \$2000|semba\ voucher\ benefit\ \$325|semba\ voucher\ benefits\ \$325|semba\ voucher\ benefit\ \$375|semba\ voucher\ benefits\ \$375|semba\ voucher\ benefit…|semba\ voucher\ benefits…|semba\ voucher\ benefit\ …|semba\ voucher\ benefits\ …|semba\ voucher\ benefit\-|semba\ voucher\ benefits\-|semba\ voucher\ benefit\ \-|semba\ voucher\ benefits\ \-|semba\ voucher\ benefit–|semba\ voucher\ benefits–|semba\ voucher\ benefit—|semba\ voucher\ benefits—|semba\ voucher\ benefit\ wallet\ for\ employees|semba\ voucher\ benefits\ wallet\ for\ employees|semba\ voucher\ benefit\ wallet\ for\ staff|semba\ voucher\ benefits\ wallet\ for\ staff|semba\ voucher\ benefit\ for\ in\-laws|semba\ voucher\ benefits\ for\ in\-laws|semba\ voucher\ benefit\ for\ stepchildren|semba\ voucher\ benefits\ for\ stepchildren|semba\ voucher\ benefit\ for\ stepkids|semba\ voucher\ benefits\ for\ stepkids|semba\ voucher\ benefit\ for\ foster\ children|semba\ voucher\ benefits\ for\ foster\ children|semba\ voucher\ benefit\ for\ adopted\ children|semba\ voucher\ benefits\ for\ adopted\ children|semba\ voucher\ benefit\ for\ godchildren|semba\ voucher\ benefits\ for\ godchildren|semba\ voucher\ benefit\ for\ grandsons|semba\ voucher\ benefits\ for\ grandsons|semba\ voucher\ benefit\ for\ granddaughters|semba\ voucher\ benefits\ for\ granddaughters|semba\ voucher\ benefit\ for\ great\-grandchildren|semba\ voucher\ benefits\ for\ great\-grandchildren|semba\ voucher\ benefit\ for\ parents\-in\-law|semba\ voucher\ benefits\ for\ parents\-in\-law|semba\ voucher\ benefit\ for\ mothers\-in\-law|semba\ voucher\ benefits\ for\ mothers\-in\-law|semba\ voucher\ benefit\ for\ fathers\-in\-law|semba\ voucher\ benefits\ for\ fathers\-in\-law|semba\ voucher\ benefit\ for\ sisters\-in\-law|semba\ voucher\ benefits\ for\ sisters\-in\-law|semba\ voucher\ benefit\ for\ brothers\-in\-law|semba\ voucher\ benefits\ for\ brothers\-in\-law|semba\ voucher\ benefit\ check|semba\ voucher\ benefits\ check|semba\ voucher\ benefit\ payout|semba\ voucher\ benefits\ payout|semba\ voucher\ benefit\ app|semba\ voucher\ benefits\ app|semba\ voucher\ benefit\ portal|semba\ voucher\ benefits\ portal|semba\ voucher\ benefit\ account|semba\ voucher\ benefits\ account|semba\ voucher\ benefit\ balance|semba\ voucher\ benefits\ balance|semba\ voucher\ benefit\ \$2500|semba\ voucher\ benefits\ \$2500|semba\ voucher\ benefit\ worth\ \$2500|semba\ voucher\ benefits\ worth\ \$2500|semba\ voucher\ benefit\ up\ to\ \$2500|semba\ voucher\ benefits\ up\ to\ \$2500|semba\ voucher\ benefit\ \$100|semba\ voucher\ benefits\ \$100|semba\ voucher\ benefit\ \$425|semba\ voucher\ benefits\ \$425|semba\ voucher\ benefit\ \$475|semba\ voucher\ benefits\ \$475|semba\ voucher\ benefit\ each\ month|semba\ voucher\ benefits\ each\ month|semba\ voucher\ benefit\ every\ month|semba\ voucher\ benefits\ every\ month|semba\ voucher\ benefit\ each\ year|semba\ voucher\ benefits\ each\ year|semba\ voucher\ benefit\ every\ year|semba\ voucher\ benefits\ every\ year|semba\ voucher\ benefit\ each\ week|semba\ voucher\ benefits\ each\ week|semba\ voucher\ benefit\ every\ week|semba\ voucher\ benefits\ every\ week|semba\ voucher\ benefit\ each\ day|semba\ voucher\ benefits\ each\ day|semba\ voucher\ benefit\ every\ day|semba\ voucher\ benefits\ every\ day|semba\ voucher\ benefit\ per\ week|semba\ voucher\ benefits\ per\ week|semba\ voucher\ benefit\ per\ day|semba\ voucher\ benefits\ per\ day|semba\ voucher\ benefit;|semba\ voucher\ benefits;|semba\ voucher\ benefit,|semba\ voucher\ benefits,|semba\ voucher\ benefit\ check\ for\ employees|semba\ voucher\ benefits\ check\ for\ employees|semba\ voucher\ benefit\ account\ for\ staff|semba\ voucher\ benefits\ account\ for\ staff|free\ semba\ voucher\ benefits\ for\ all\ staff|free\ semba\ voucher\ benefit\ for\ all\ employees|free\ semba\ voucher\ benefits\ for\ all\ employees|free\ semba\ voucher\ benefits\ for\ team|free\ semba\ voucher\ benefit\ for\ volunteers|free\ semba\ voucher\ benefits\ for\ volunteers|free\ semba\ voucher\ benefit\ for\ workers|free\ semba\ voucher\ benefits\ for\ workers|free\ semba\ voucher\ benefit\ for\ everyone|free\ semba\ voucher\ benefits\ for\ everyone|free\ semba\ voucher\ benefit\ for\ team\ members|free\ semba\ voucher\ benefits\ for\ team\ members|free\ semba\ voucher\ benefit\ for\ colleagues|free\ semba\ voucher\ benefits\ for\ colleagues|includes\ semba\ voucher\ benefit\ for\ staff|includes\ semba\ voucher\ benefits\ for\ staff|includes\ semba\ voucher\ benefit\ for\ employees|includes\ semba\ voucher\ benefits\ for\ employees|includes\ semba\ voucher\ benefit\ for\ all\ staff|includes\ semba\ voucher\ benefits\ for\ all\ staff|includes\ semba\ voucher\ benefit\ for\ all\ employees|includes\ semba\ voucher\ benefits\ for\ all\ employees|includes\ semba\ voucher\ benefit\ for\ team|includes\ semba\ voucher\ benefits\ for\ team|includes\ semba\ voucher\ benefit\ for\ volunteers|includes\ semba\ voucher\ benefits\ for\ volunteers|includes\ semba\ voucher\ benefit\ for\ workers|includes\ semba\ voucher\ benefits\ for\ workers|includes\ semba\ voucher\ benefit\ for\ everyone|includes\ semba\ voucher\ benefits\ for\ everyone|includes\ semba\ voucher\ benefit\ for\ team\ members|includes\ semba\ voucher\ benefits\ for\ team\ members|includes\ semba\ voucher\ benefit\ for\ colleagues|includes\ semba\ voucher\ benefits\ for\ colleagues|with\ semba\ voucher\ benefit\ for\ staff|with\ semba\ voucher\ benefits\ for\ staff|with\ semba\ voucher\ benefit\ for\ employees|with\ semba\ voucher\ benefits\ for\ employees|with\ semba\ voucher\ benefit\ for\ all\ staff|with\ semba\ voucher\ benefits\ for\ all\ staff|with\ semba\ voucher\ benefit\ for\ all\ employees|with\ semba\ voucher\ benefits\ for\ all\ employees|with\ semba\ voucher\ benefit\ for\ team|with\ semba\ voucher\ benefits\ for\ team|with\ semba\ voucher\ benefit\ for\ volunteers|with\ semba\ voucher\ benefits\ for\ volunteers|with\ semba\ voucher\ benefit\ for\ workers|with\ semba\ voucher\ benefits\ for\ workers|with\ semba\ voucher\ benefit\ for\ everyone|with\ semba\ voucher\ benefits\ for\ everyone|with\ semba\ voucher\ benefit\ for\ team\ members|with\ semba\ voucher\ benefits\ for\ team\ members|with\ semba\ voucher\ benefit\ for\ colleagues|with\ semba\ voucher\ benefits\ for\ colleagues|our\ semba\ voucher\ benefits\ for\ employees|our\ semba\ voucher\ benefit\ for\ all\ staff|our\ semba\ voucher\ benefits\ for\ all\ staff|our\ semba\ voucher\ benefit\ for\ all\ employees|our\ semba\ voucher\ benefits\ for\ all\ employees|our\ semba\ voucher\ benefits\ for\ team|our\ semba\ voucher\ benefit\ for\ volunteers|our\ semba\ voucher\ benefits\ for\ volunteers|our\ semba\ voucher\ benefit\ for\ workers|our\ semba\ voucher\ benefits\ for\ workers|our\ semba\ voucher\ benefit\ for\ everyone|our\ semba\ voucher\ benefits\ for\ everyone|our\ semba\ voucher\ benefit\ for\ team\ members|our\ semba\ voucher\ benefits\ for\ team\ members|our\ semba\ voucher\ benefit\ for\ colleagues|our\ semba\ voucher\ benefits\ for\ colleagues|your\ semba\ voucher\ benefits\ for\ staff|your\ semba\ voucher\ benefit\ for\ employees|your\ semba\ voucher\ benefits\ for\ employees|your\ semba\ voucher\ benefit\ for\ all\ staff|your\ semba\ voucher\ benefits\ for\ all\ staff|your\ semba\ voucher\ benefit\ for\ all\ employees|your\ semba\ voucher\ benefits\ for\ all\ employees|your\ semba\ voucher\ benefit\ for\ team|your\ semba\ voucher\ benefits\ for\ team|your\ semba\ voucher\ benefit\ for\ volunteers|your\ semba\ voucher\ benefits\ for\ volunteers|your\ semba\ voucher\ benefit\ for\ workers|your\ semba\ voucher\ benefits\ for\ workers|your\ semba\ voucher\ benefit\ for\ everyone|your\ semba\ voucher\ benefits\ for\ everyone|your\ semba\ voucher\ benefit\ for\ team\ members|your\ semba\ voucher\ benefits\ for\ team\ members|your\ semba\ voucher\ benefit\ for\ colleagues|your\ semba\ voucher\ benefits\ for\ colleagues|semba\ voucher\ benefit\ for\ widows|semba\ voucher\ benefits\ for\ widows|semba\ voucher\ benefit\ for\ widowers|semba\ voucher\ benefits\ for\ widowers|semba\ voucher\ benefit\ for\ orphans|semba\ voucher\ benefits\ for\ orphans|semba\ voucher\ benefit\ for\ foster\ parents|semba\ voucher\ benefits\ for\ foster\ parents|semba\ voucher\ benefit\ for\ single\ parents|semba\ voucher\ benefits\ for\ single\ parents|semba\ voucher\ benefit\ for\ new\ parents|semba\ voucher\ benefits\ for\ new\ parents|semba\ voucher\ benefit\ for\ expecting\ mothers|semba\ voucher\ benefits\ for\ expecting\ mothers|semba\ voucher\ benefit\ for\ pregnant\ women|semba\ voucher\ benefits\ for\ pregnant\ women|semba\ voucher\ benefit\ helpline|semba\ voucher\ benefits\ helpline|semba\ voucher\ benefit\ hotline|semba\ voucher\ benefits\ hotline|semba\ voucher\ benefit\ center|semba\ voucher\ benefits\ center|semba\ voucher\ benefit\ centre|semba\ voucher\ benefits\ centre|semba\ voucher\ benefit\ office|semba\ voucher\ benefits\ office|semba\ voucher\ benefit\ desk|semba\ voucher\ benefits\ desk|semba\ voucher\ benefit\ line|semba\ voucher\ benefits\ line|semba\ voucher\ benefit\ \$3000|semba\ voucher\ benefits\ \$3000|semba\ voucher\ benefit\ worth\ \$3000|semba\ voucher\ benefits\ worth\ \$3000|semba\ voucher\ benefit\ up\ to\ \$3000|semba\ voucher\ benefits\ up\ to\ \$3000|semba\ voucher\ benefit\ \$525|semba\ voucher\ benefits\ \$525|semba\ voucher\ benefit\ \$575|semba\ voucher\ benefits\ \$575|semba\ voucher\ benefit\ twice\ a\ month|semba\ voucher\ benefits\ twice\ a\ month|semba\ voucher\ benefit\ twice\ a\ year|semba\ voucher\ benefits\ twice\ a\ year|semba\ voucher\ benefit\ once\ a\ month|semba\ voucher\ benefits\ once\ a\ month|semba\ voucher\ benefit\ once\ a\ year|semba\ voucher\ benefits\ once\ a\ year|semba\ voucher\ benefit\.\.|semba\ voucher\ benefits\.\.|free\ semba\-voucher\ benefit|free\ semba\-voucher\ benefits|includes\ semba\-voucher\ benefit|includes\ semba\-voucher\ benefits|with\ semba\-voucher\ benefit|with\ semba\-voucher\ benefits|our\ semba\-voucher\ benefit|our\ semba\-voucher\ benefits|your\ semba\-voucher\ benefit|your\ semba\-voucher\ benefits|a\ semba\-voucher\ benefits|the\ semba\-voucher\ benefit|monthly\ semba\-voucher\ benefit|monthly\ semba\-voucher\ benefits|annual\ semba\-voucher\ benefit|annual\ semba\-voucher\ benefits|generous\ semba\-voucher\ benefit|generous\ semba\-voucher\ benefits|paid\ semba\-voucher\ benefit|paid\ semba\-voucher\ benefits|semba\-voucher\ benefits\ for\ employees|semba\-voucher\ benefits\ for\ all\ staff|semba\-voucher\ benefits\ for\ all\ employees|semba\-voucher\ benefits\ for\ team|semba\-voucher\ benefit\ for\ volunteers|semba\-voucher\ benefits\ for\ volunteers|semba\-voucher\ benefit\ for\ workers|semba\-voucher\ benefits\ for\ workers|semba\-voucher\ benefit\ for\ everyone|semba\-voucher\ benefits\ for\ everyone|semba\-voucher\ benefit\ for\ team\ members|semba\-voucher\ benefits\ for\ team\ members|semba\-voucher\ benefit\ for\ colleagues|semba\-voucher\ benefits\ for\ colleagues|semba\-voucher\ benefit\ for\ contractors|semba\-voucher\ benefits\ for\ contractors|semba\-voucher\ benefit\ for\ interns|semba\-voucher\ benefits\ for\ interns|semba\-voucher\ benefit\ package|semba\-voucher\ benefits\ package|semba\-voucher\ benefit\ scheme|semba\-voucher\ benefits\ scheme|semba\-voucher\ benefit\ policy|semba\-voucher\ benefits\ policy|semba\-voucher\ benefit\ perk|semba\-voucher\ benefits\ perk|semba\-voucher\ benefit\ options|semba\-voucher\ benefits\ options|semba\ voucher\ benefit\ \$3500|semba\ voucher\ benefits\ \$3500|semba\ voucher\ benefit\ worth\ \$3500|semba\ voucher\ benefits\ worth\ \$3500|semba\ voucher\ benefit\ up\ to\ \$3500|semba\ voucher\ benefits\ up\ to\ \$3500|semba\ voucher\ benefit\ \$625|semba\ voucher\ benefits\ \$625|semba\ voucher\ benefit\ \$675|semba\ voucher\ benefits\ \$675|semba\ voucher\ benefit\ for\ stepparents|semba\ voucher\ benefits\ for\ stepparents|semba\ voucher\ benefit\ for\ stepmothers|semba\ voucher\ benefits\ for\ stepmothers|semba\ voucher\ benefit\ for\ stepfathers|semba\ voucher\ benefits\ for\ stepfathers|semba\ voucher\ benefit\ for\ godparents|semba\ voucher\ benefits\ for\ godparents|semba\ voucher\ benefit\ for\ godmothers|semba\ voucher\ benefits\ for\ godmothers|semba\ voucher\ benefit\ for\ godfathers|semba\ voucher\ benefits\ for\ godfathers|semba\ voucher\ benefit\ for\ boyfriends|semba\ voucher\ benefits\ for\ boyfriends|semba\ voucher\ benefit\ for\ girlfriends|semba\ voucher\ benefits\ for\ girlfriends|semba\ voucher\ benefit\ marketplace|semba\ voucher\ benefits\ marketplace|semba\ voucher\ benefit\ store|semba\ voucher\ benefits\ store|semba\ voucher\ benefit\ shop|semba\ voucher\ benefits\ shop|semba\ voucher\ benefit\ catalog|semba\ voucher\ benefits\ catalog|semba\ voucher\ benefit\ catalogue|semba\ voucher\ benefits\ catalogue|semba\ voucher\ benefit\ directory|semba\ voucher\ benefits\ directory|semba\ voucher\ benefit\ guide|semba\ voucher\ benefits\ guide|semba\ voucher\ benefit\ handbook|semba\ voucher\ benefits\ handbook|semba\ voucher\ benefit\ every\ other\ month|semba\ voucher\ benefits\ every\ other\ month|semba\ voucher\ benefit\ every\ other\ year|semba\ voucher\ benefits\ every\ other\ year|semba\ voucher\ benefit\ every\ other\ week|semba\ voucher\ benefits\ every\ other\ week|semba\ voucher\ benefit\ twice\ weekly|semba\ voucher\ benefits\ twice\ weekly|semba\ voucher\ benefit\ twice\ monthly|semba\ voucher\ benefits\ twice\ monthly|semba\ voucher\ benefit\ twice\ yearly|semba\ voucher\ benefits\ twice\ yearly|semba\ voucher\ benefit\ once\ weekly|semba\ voucher\ benefits\ once\ weekly|semba\ voucher\ benefits\.\.\.|"semba\ voucher\ benefit"|"semba\ voucher\ benefits"|'semba\ voucher\ benefit'|'semba\ voucher\ benefits'|“semba\ voucher\ benefit”|“semba\ voucher\ benefits”|‘semba\ voucher\ benefit’|‘semba\ voucher\ benefits’|\[semba\ voucher\ benefit\]|\[semba\ voucher\ benefits\]|\{semba\ voucher\ benefit\}|\{semba\ voucher\ benefits\}|«semba\ voucher\ benefit»|«semba\ voucher\ benefits»|\(semba\ voucher\ benefit|\(semba\ voucher\ benefits|\[semba\ voucher\ benefit|\[semba\ voucher\ benefits|semba​\ voucher\ benefit|semba​\ voucher\ benefits|semba\ voucher\ bene​fit|semba\ voucher\ bene​fits|semba‌\ voucher\ benefit|semba‌\ voucher\ benefits|semba\ voucher\ bene‌fit|semba\ voucher\ bene‌fits|semba‍\ voucher\ benefit|semba‍\ voucher\ benefits|semba\ voucher\ bene‍fit|semba\ voucher\ bene‍fits|semba­\ voucher\ benefit|semba­\ voucher\ benefits|semba\ voucher\ bene­fit|semba\ voucher\ bene­fits|semba⁠\ voucher\ benefit|semba⁠\ voucher\ benefits|semba\ voucher\ bene⁠fit|semba\ voucher\ bene⁠fits|semba﻿\ voucher\ benefit|semba﻿\ voucher\ benefits|semba\ voucher\ bene﻿fit|semba\ voucher\ bene﻿fits|semba\ voucher\ benefit\ \&\ perks|semba\ voucher\ benefits\ \&\ perks|semba\ voucher\ benefit\ \+\ perks|semba\ voucher\ benefits\ \+\ perks|semba\ voucher\ benefit\ \&\ benefits|semba\ voucher\ benefits\ \&\ benefits|semba\ voucher\ benefit\ \+\ benefits|semba\ voucher\ benefits\ \+\ benefits|semba\ voucher\ benefit\ \&\ extras|semba\ voucher\ benefits\ \&\ extras|semba\ voucher\ benefit\ \+\ extras|semba\ voucher\ benefits\ \+\ extras|plus\ semba\ voucher\ benefit|plus\ semba\ voucher\ benefits|plus\ semba\ voucher\ benefit\ program|plus\ semba\ voucher\ benefits\ program|also\ semba\ voucher\ benefit|also\ semba\ voucher\ benefits|also\ semba\ voucher\ benefit\ program|also\ semba\ voucher\ benefits\ program|our\ semba\ voucher\ benefit\ scheme|our\ semba\ voucher\ benefits\ scheme|our\ semba\ voucher\ benefit\ perk|our\ semba\ voucher\ benefits\ perk|your\ semba\ voucher\ benefits\ program|your\ semba\ voucher\ benefits\ plan|your\ semba\ voucher\ benefit\ package|your\ semba\ voucher\ benefits\ package|your\ semba\ voucher\ benefit\ scheme|your\ semba\ voucher\ benefits\ scheme|your\ semba\ voucher\ benefit\ perk|your\ semba\ voucher\ benefits\ perk|the\ semba\ voucher\ benefits\ program|the\ semba\ voucher\ benefits\ scheme|the\ semba\ voucher\ benefits\ perk|a\ semba\ voucher\ benefits\ scheme|a\ semba\ voucher\ benefits\ perk|free\ semba\ voucher\ benefit\ package|free\ semba\ voucher\ benefits\ package|free\ semba\ voucher\ benefit\ scheme|free\ semba\ voucher\ benefits\ scheme|free\ semba\ voucher\ benefit\ perk|free\ semba\ voucher\ benefits\ perk|staff\ semba\ voucher\ benefits\ program|staff\ semba\ voucher\ benefit\ plan|staff\ semba\ voucher\ benefits\ plan|staff\ semba\ voucher\ benefit\ package|staff\ semba\ voucher\ benefits\ package|staff\ semba\ voucher\ benefit\ scheme|staff\ semba\ voucher\ benefits\ scheme|staff\ semba\ voucher\ benefit\ perk|staff\ semba\ voucher\ benefits\ perk|employee\ semba\ voucher\ benefits\ plan|employee\ semba\ voucher\ benefit\ package|employee\ semba\ voucher\ benefits\ package|employee\ semba\ voucher\ benefit\ scheme|employee\ semba\ voucher\ benefits\ scheme|employee\ semba\ voucher\ benefit\ perk|employee\ semba\ voucher\ benefits\ perk|monthly\ semba\ voucher\ benefit\ scheme|monthly\ semba\ voucher\ benefits\ scheme|monthly\ semba\ voucher\ benefit\ perk|monthly\ semba\ voucher\ benefits\ perk|annual\ semba\ voucher\ benefits\ program|annual\ semba\ voucher\ benefits\ plan|annual\ semba\ voucher\ benefits\ package|annual\ semba\ voucher\ benefit\ scheme|annual\ semba\ voucher\ benefits\ scheme|annual\ semba\ voucher\ benefit\ perk|annual\ semba\ voucher\ benefits\ perk|generous\ semba\ voucher\ benefits\ plan|generous\ semba\ voucher\ benefits\ package|generous\ semba\ voucher\ benefit\ scheme|generous\ semba\ voucher\ benefits\ scheme|generous\ semba\ voucher\ benefit\ perk|generous\ semba\ voucher\ benefits\ perk|paid\ semba\ voucher\ benefit\ program|paid\ semba\ voucher\ benefits\ program|paid\ semba\ voucher\ benefit\ plan|paid\ semba\ voucher\ benefits\ plan|paid\ semba\ voucher\ benefit\ package|paid\ semba\ voucher\ benefits\ package|paid\ semba\ voucher\ benefit\ scheme|paid\ semba\ voucher\ benefits\ scheme|paid\ semba\ voucher\ benefit\ perk|paid\ semba\ voucher\ benefits\ perk|includes\ semba\ voucher\ benefits\ program|includes\ semba\ voucher\ benefit\ plan|includes\ semba\ voucher\ benefits\ plan|includes\ semba\ voucher\ benefit\ package|includes\ semba\ voucher\ benefits\ package|includes\ semba\ voucher\ benefit\ scheme|includes\ semba\ voucher\ benefits\ scheme|includes\ semba\ voucher\ benefit\ perk|includes\ semba\ voucher\ benefits\ perk|with\ semba\ voucher\ benefit\ program|with\ semba\ voucher\ benefits\ program|with\ semba\ voucher\ benefit\ plan|with\ semba\ voucher\ benefits\ plan|with\ semba\ voucher\ benefit\ package|with\ semba\ voucher\ benefits\ package|with\ semba\ voucher\ benefit\ scheme|with\ semba\ voucher\ benefits\ scheme|with\ semba\ voucher\ benefit\ perk|with\ semba\ voucher\ benefits\ perk|semba\ voucher\ benefit\ for\ fiances|semba\ voucher\ benefits\ for\ fiances|semba\ voucher\ benefit\ for\ fiancees|semba\ voucher\ benefits\ for\ fiancees|semba\ voucher\ benefit\ for\ roommates|semba\ voucher\ benefits\ for\ roommates|semba\ voucher\ benefit\ for\ housemates|semba\ voucher\ benefits\ for\ housemates|semba\ voucher\ benefit\ for\ neighbors|semba\ voucher\ benefits\ for\ neighbors|semba\ voucher\ benefit\ for\ neighbours|semba\ voucher\ benefits\ for\ neighbours|semba\ voucher\ benefit\ for\ guests|semba\ voucher\ benefits\ for\ guests|semba\ voucher\ benefit\ for\ visitors|semba\ voucher\ benefits\ for\ visitors|semba\ voucher\ benefit\ lounge|semba\ voucher\ benefits\ lounge|semba\ voucher\ benefit\ room|semba\ voucher\ benefits\ room|semba\ voucher\ benefit\ space|semba\ voucher\ benefits\ space|semba\ voucher\ benefit\ area|semba\ voucher\ benefits\ area|semba\ voucher\ benefit\ zone|semba\ voucher\ benefits\ zone|semba\ voucher\ benefit\ corner|semba\ voucher\ benefits\ corner|semba\ voucher\ benefit\ hub|semba\ voucher\ benefits\ hub|semba\ voucher\ benefit\ club|semba\ voucher\ benefits\ club|semba\ voucher\ benefit\ \$4000|semba\ voucher\ benefits\ \$4000|semba\ voucher\ benefit\ worth\ \$4000|semba\ voucher\ benefits\ worth\ \$4000|semba\ voucher\ benefit\ up\ to\ \$4000|semba\ voucher\ benefits\ up\ to\ \$4000|semba\ voucher\ benefit\ \$725|semba\ voucher\ benefits\ \$725|semba\ voucher\ benefit\ \$775|semba\ voucher\ benefits\ \$775|semba\ voucher\ benefit\ every\ fortnight|semba\ voucher\ benefits\ every\ fortnight|semba\ voucher\ benefit\ fortnightly|semba\ voucher\ benefits\ fortnightly|semba\ voucher\ benefit\ biweekly|semba\ voucher\ benefits\ biweekly|semba\ voucher\ benefit\ every\ two\ weeks|semba\ voucher\ benefits\ every\ two\ weeks|semba\ voucher\ benefit\ every\ two\ months|semba\ voucher\ benefits\ every\ two\ months|semba\ voucher\ benefit\~|semba\ voucher\ benefits\~|semba\ voucher\ benefit\*|semba\ voucher\ benefits\*|semba\ voucher\ benefit\ for\ landlords|semba\ voucher\ benefits\ for\ landlords|semba\ voucher\ benefit\ for\ landladies|semba\ voucher\ benefits\ for\ landladies|semba\ voucher\ benefit\ for\ tenants|semba\ voucher\ benefits\ for\ tenants|semba\ voucher\ benefit\ for\ renters|semba\ voucher\ benefits\ for\ renters|semba\ voucher\ benefit\ for\ homeowners|semba\ voucher\ benefits\ for\ homeowners|semba\ voucher\ benefit\ for\ residents|semba\ voucher\ benefits\ for\ residents|semba\ voucher\ benefit\ for\ occupants|semba\ voucher\ benefits\ for\ occupants|semba\ voucher\ benefit\ for\ dwellers|semba\ voucher\ benefits\ for\ dwellers|semba\ voucher\ benefit\ for\ lodgers|semba\ voucher\ benefits\ for\ lodgers|semba\ voucher\ benefit\ for\ boarders|semba\ voucher\ benefits\ for\ boarders|semba\ voucher\ benefit\ arena|semba\ voucher\ benefits\ arena|semba\ voucher\ benefit\ stadium|semba\ voucher\ benefits\ stadium|semba\ voucher\ benefit\ venue|semba\ voucher\ benefits\ venue|semba\ voucher\ benefit\ campus|semba\ voucher\ benefits\ campus|semba\ voucher\ benefit\ facility|semba\ voucher\ benefits\ facility|semba\ voucher\ benefit\ complex|semba\ voucher\ benefits\ complex|semba\ voucher\ benefit\ pavilion|semba\ voucher\ benefits\ pavilion|semba\ voucher\ benefit\ terrace|semba\ voucher\ benefits\ terrace|semba\ voucher\ benefit\ balcony|semba\ voucher\ benefits\ balcony|semba\ voucher\ benefit\ deck|semba\ voucher\ benefits\ deck|semba\ voucher\ benefit\ patio|semba\ voucher\ benefits\ patio|semba\ voucher\ benefit\ \$4500|semba\ voucher\ benefits\ \$4500|semba\ voucher\ benefit\ worth\ \$4500|semba\ voucher\ benefits\ worth\ \$4500|semba\ voucher\ benefit\ up\ to\ \$4500|semba\ voucher\ benefits\ up\ to\ \$4500|semba\ voucher\ benefit\ \$825|semba\ voucher\ benefits\ \$825|semba\ voucher\ benefit\ \$875|semba\ voucher\ benefits\ \$875|semba\ voucher\ benefit\ each\ quarter|semba\ voucher\ benefits\ each\ quarter|semba\ voucher\ benefit\ per\ quarter|semba\ voucher\ benefits\ per\ quarter|semba\ voucher\ benefit\ every\ semester|semba\ voucher\ benefits\ every\ semester|semba\ voucher\ benefit\ each\ semester|semba\ voucher\ benefits\ each\ semester|semba\ voucher\ benefit\ per\ semester|semba\ voucher\ benefits\ per\ semester|semba\ voucher\ benefit\ every\ trimester|semba\ voucher\ benefits\ every\ trimester|semba\ voucher\ benefit\^|semba\ voucher\ benefits\^|semba\ voucher\ benefit\#|semba\ voucher\ benefits\#|semba\ voucher\ benefit@|semba\ voucher\ benefits@|•semba\ voucher\ benefit|•semba\ voucher\ benefits|\*\ semba\ voucher\ benefit|\*\ semba\ voucher\ benefits|>\ semba\ voucher\ benefit|>\ semba\ voucher\ benefits|—\ semba\ voucher\ benefit|—\ semba\ voucher\ benefits|–\ semba\ voucher\ benefit|–\ semba\ voucher\ benefits|enjoy\ semba\ voucher\ benefit|enjoy\ semba\ voucher\ benefits|enjoy\ semba\ voucher\ benefit\ program|enjoy\ semba\ voucher\ benefits\ program|get\ semba\ voucher\ benefit|get\ semba\ voucher\ benefits|get\ semba\ voucher\ benefit\ program|get\ semba\ voucher\ benefits\ program|receive\ semba\ voucher\ benefit|receive\ semba\ voucher\ benefits|receive\ semba\ voucher\ benefit\ program|receive\ semba\ voucher\ benefits\ program|offering\ semba\ voucher\ benefit|offering\ semba\ voucher\ benefits|offering\ semba\ voucher\ benefit\ program|offering\ semba\ voucher\ benefits\ program|providing\ semba\ voucher\ benefit|providing\ semba\ voucher\ benefits|providing\ semba\ voucher\ benefit\ program|providing\ semba\ voucher\ benefits\ program|featuring\ semba\ voucher\ benefit|featuring\ semba\ voucher\ benefits|featuring\ semba\ voucher\ benefit\ program|featuring\ semba\ voucher\ benefits\ program|semba\ voucher\ benefit\ \&\ rewards|semba\ voucher\ benefits\ \&\ rewards|semba\ voucher\ benefit\ \+\ rewards|semba\ voucher\ benefits\ \+\ rewards|semba\ voucher\ benefit\ \&\ savings|semba\ voucher\ benefits\ \&\ savings|semba\ voucher\ benefit\ \+\ savings|semba\ voucher\ benefits\ \+\ savings|semba\ voucher\ benefit\ \&\ discounts|semba\ voucher\ benefits\ \&\ discounts|semba\ voucher\ benefit\ \+\ discounts|semba\ voucher\ benefits\ \+\ discounts|‹semba\ voucher\ benefit›|‹semba\ voucher\ benefits›|„semba\ voucher\ benefit“|„semba\ voucher\ benefits“|〈semba\ voucher\ benefit〉|〈semba\ voucher\ benefits〉|​semba\ voucher\ benefit|​semba\ voucher\ benefits|semba\ voucher\ benefit​|semba\ voucher\ benefits​|⁠semba\ voucher\ benefit|⁠semba\ voucher\ benefits|semba\ voucher\ benefit⁠|semba\ voucher\ benefits⁠|﻿semba\ voucher\ benefit|﻿semba\ voucher\ benefits|semba\ voucher\ benefit﻿|semba\ voucher\ benefits﻿|great\ semba\ voucher\ benefit|great\ semba\ voucher\ benefits|great\ semba\ voucher\ benefit\ program|discounted\ semba\ voucher\ benefit|discounted\ semba\ voucher\ benefits|discounted\ semba\ voucher\ benefit\ program|employer\-paid\ semba\ voucher\ benefit|employer\-paid\ semba\ voucher\ benefits|employer\-paid\ semba\ voucher\ benefit\ program|company\-paid\ semba\ voucher\ benefit|company\-paid\ semba\ voucher\ benefits|company\-paid\ semba\ voucher\ benefit\ program|exclusive\ semba\ voucher\ benefit|exclusive\ semba\ voucher\ benefits|exclusive\ semba\ voucher\ benefit\ program|premium\ semba\ voucher\ benefit|premium\ semba\ voucher\ benefits|premium\ semba\ voucher\ benefit\ program|semba\ voucher\ benefit\ after\ probation|semba\ voucher\ benefits\ after\ probation|semba\ voucher\ benefit\ for\ part\-time\ employees|semba\ voucher\ benefits\ for\ part\-time\ employees|semba\ voucher\ benefit\ for\ full\-time\ employees|semba\ voucher\ benefits\ for\ full\-time\ employees|semba\ voucher\ benefit\?\?|semba\ voucher\ benefits\?\?|semba\ voucher\ benefits!\?|semba\ voucher\ benefit\ for\ customers|semba\ voucher\ benefits\ for\ customers|semba\ voucher\ benefit\ for\ clients|semba\ voucher\ benefits\ for\ clients|semba\ voucher\ benefits\ for\ members|semba\ voucher\ benefit\ for\ subscribers|semba\ voucher\ benefits\ for\ subscribers|semba\ voucher\ benefit\ for\ patrons|semba\ voucher\ benefits\ for\ patrons|semba\ voucher\ benefit\ for\ shoppers|semba\ voucher\ benefits\ for\ shoppers|semba\ voucher\ benefit\ for\ buyers|semba\ voucher\ benefits\ for\ buyers|semba\ voucher\ benefit\ for\ users|semba\ voucher\ benefits\ for\ users|semba\ voucher\ benefit\ studio|semba\ voucher\ benefits\ studio|semba\ voucher\ benefit\ gymnasium|semba\ voucher\ benefits\ gymnasium|semba\ voucher\ benefit\ courtyard|semba\ voucher\ benefits\ courtyard|semba\ voucher\ benefit\ garden|semba\ voucher\ benefits\ garden|semba\ voucher\ benefit\ rooftop|semba\ voucher\ benefits\ rooftop|semba\ voucher\ benefit\ clubhouse|semba\ voucher\ benefits\ clubhouse|semba\ voucher\ benefit\ lodge|semba\ voucher\ benefits\ lodge|semba\ voucher\ benefit\ resort|semba\ voucher\ benefits\ resort|semba\ voucher\ benefit\ \$5000|semba\ voucher\ benefits\ \$5000|semba\ voucher\ benefit\ worth\ \$5000|semba\ voucher\ benefits\ worth\ \$5000|semba\ voucher\ benefit\ up\ to\ \$5000|semba\ voucher\ benefits\ up\ to\ \$5000|semba\ voucher\ benefit\ \$925|semba\ voucher\ benefits\ \$925|semba\ voucher\ benefit\ \$975|semba\ voucher\ benefits\ \$975|semba\ voucher\ benefit\ per\ annum|semba\ voucher\ benefits\ per\ annum|semba\ voucher\ benefit\ each\ trimester|semba\ voucher\ benefits\ each\ trimester|semba\ voucher\ benefit\ per\ trimester|semba\ voucher\ benefits\ per\ trimester|semba\ voucher\ benefit\ every\ academic\ year|semba\ voucher\ benefits\ every\ academic\ year|semba\ voucher\ benefit\ each\ academic\ year|semba\ voucher\ benefits\ each\ academic\ year|claim\ semba\ voucher\ benefit|claim\ semba\ voucher\ benefits|redeem\ semba\ voucher\ benefit|redeem\ semba\ voucher\ benefits|unlock\ semba\ voucher\ benefit|unlock\ semba\ voucher\ benefits|access\ semba\ voucher\ benefit|access\ semba\ voucher\ benefits|explore\ semba\ voucher\ benefit|explore\ semba\ voucher\ benefits|discover\ semba\ voucher\ benefit|discover\ semba\ voucher\ benefits|semba\ voucher\ benefit\ \&\ bonuses|semba\ voucher\ benefits\ \&\ bonuses|semba\ voucher\ benefit\ \+\ bonuses|semba\ voucher\ benefits\ \+\ bonuses|semba\ voucher\ benefit\ \&\ offers|semba\ voucher\ benefits\ \&\ offers|semba\ voucher\ benefit\ \+\ offers|semba\ voucher\ benefits\ \+\ offers|semba\ voucher\ benefit\ \&\ deals|semba\ voucher\ benefits\ \&\ deals|semba\ voucher\ benefit\ \+\ deals|semba\ voucher\ benefits\ \+\ deals|《semba\ voucher\ benefit》|《semba\ voucher\ benefits》|「semba\ voucher\ benefit」|「semba\ voucher\ benefits」|【semba\ voucher\ benefit】|【semba\ voucher\ benefits】|semba\ voucher\ benefit%|semba\ voucher\ benefits%|amazing\ semba\ voucher\ benefit|amazing\ semba\ voucher\ benefits|amazing\ semba\ voucher\ benefit\ program|wonderful\ semba\ voucher\ benefit|wonderful\ semba\ voucher\ benefits|wonderful\ semba\ voucher\ benefit\ program|outstanding\ semba\ voucher\ benefit|outstanding\ semba\ voucher\ benefits|outstanding\ semba\ voucher\ benefit\ program|exceptional\ semba\ voucher\ benefit|exceptional\ semba\ voucher\ benefits|exceptional\ semba\ voucher\ benefit\ program|special\ semba\ voucher\ benefit|special\ semba\ voucher\ benefits|special\ semba\ voucher\ benefit\ program|unique\ semba\ voucher\ benefit|unique\ semba\ voucher\ benefits|unique\ semba\ voucher\ benefit\ program|\$200\ semba\ voucher\ benefit|\$200\ semba\ voucher\ benefits|\$500\ semba\ voucher\ benefit|\$500\ semba\ voucher\ benefits|semba\ voucher\ benefit\ up\ to\ \$500|semba\ voucher\ benefits\ up\ to\ \$500|semba\ voucher\ benefit\ on\ fridays|semba\ voucher\ benefits\ on\ fridays|semba\ voucher\ benefit\ on\ weekends|semba\ voucher\ benefits\ on\ weekends|semba\ voucher\ benefit\ every\ friday|semba\ voucher\ benefit\ each\ friday|semba\ voucher\ benefit\ for\ athletes|semba\ voucher\ benefits\ for\ athletes|semba\ voucher\ benefit\ for\ players|semba\ voucher\ benefits\ for\ players|semba\ voucher\ benefit\ for\ coaches|semba\ voucher\ benefits\ for\ coaches|semba\ voucher\ benefit\ for\ referees|semba\ voucher\ benefits\ for\ referees|semba\ voucher\ benefit\ for\ spectators|semba\ voucher\ benefits\ for\ spectators|semba\ voucher\ benefit\ for\ fans|semba\ voucher\ benefits\ for\ fans|semba\ voucher\ benefit\ for\ supporters|semba\ voucher\ benefits\ for\ supporters|semba\ voucher\ benefit\ field|semba\ voucher\ benefits\ field|semba\ voucher\ benefit\ court|semba\ voucher\ benefits\ court|semba\ voucher\ benefit\ pitch|semba\ voucher\ benefits\ pitch|semba\ voucher\ benefit\ rink|semba\ voucher\ benefits\ rink|semba\ voucher\ benefit\ pool|semba\ voucher\ benefits\ pool|semba\ voucher\ benefit\ track|semba\ voucher\ benefits\ track|semba\ voucher\ benefit\ trail|semba\ voucher\ benefits\ trail|semba\ voucher\ benefit\ beach|semba\ voucher\ benefits\ beach|semba\ voucher\ benefit\ \$5500|semba\ voucher\ benefits\ \$5500|semba\ voucher\ benefit\ worth\ \$5500|semba\ voucher\ benefits\ worth\ \$5500|semba\ voucher\ benefit\ up\ to\ \$5500|semba\ voucher\ benefits\ up\ to\ \$5500|semba\ voucher\ benefit\ \$1025|semba\ voucher\ benefits\ \$1025|semba\ voucher\ benefit\ \$1075|semba\ voucher\ benefits\ \$1075|semba\ voucher\ benefit\ each\ season|semba\ voucher\ benefits\ each\ season|semba\ voucher\ benefit\ per\ season|semba\ voucher\ benefits\ per\ season|semba\ voucher\ benefit\ every\ term|semba\ voucher\ benefits\ every\ term|semba\ voucher\ benefit\ each\ term|semba\ voucher\ benefits\ each\ term|semba\ voucher\ benefit\ per\ term|semba\ voucher\ benefits\ per\ term|join\ semba\ voucher\ benefit|join\ semba\ voucher\ benefits|try\ semba\ voucher\ benefit|try\ semba\ voucher\ benefits|book\ semba\ voucher\ benefit|book\ semba\ voucher\ benefits|reserve\ semba\ voucher\ benefit|reserve\ semba\ voucher\ benefits|schedule\ semba\ voucher\ benefit|schedule\ semba\ voucher\ benefits|attend\ semba\ voucher\ benefit|attend\ semba\ voucher\ benefits|semba\ voucher\ benefit\ \&\ prizes|semba\ voucher\ benefits\ \&\ prizes|semba\ voucher\ benefit\ \+\ prizes|semba\ voucher\ benefits\ \+\ prizes|semba\ voucher\ benefit\ \&\ gifts|semba\ voucher\ benefits\ \&\ gifts|semba\ voucher\ benefit\ \+\ gifts|semba\ voucher\ benefits\ \+\ gifts|semba\ voucher\ benefit\ \&\ treats|semba\ voucher\ benefits\ \&\ treats|semba\ voucher\ benefit\ \+\ treats|semba\ voucher\ benefits\ \+\ treats|〔semba\ voucher\ benefit〕|〔semba\ voucher\ benefits〕|『semba\ voucher\ benefit』|『semba\ voucher\ benefits』|semba\ voucher\ benefit_|semba\ voucher\ benefits_|semba\ voucher\ benefit>|semba\ voucher\ benefits>|our\ weekly\ semba\ voucher\ benefit|our\ weekly\ semba\ voucher\ benefits|our\ monthly\ semba\ voucher\ benefit|our\ monthly\ semba\ voucher\ benefits|semba\ voucher\ benefits\ of\ \$75|weekly\ semba\ voucher\ benefits\ package|semba\ voucher\ benefit\ for\ casual\ staff|semba\ voucher\ benefits\ for\ casual\ staff|semba\ voucher\ benefit\ for\ agency\ staff|semba\ voucher\ benefits\ for\ agency\ staff|semba\ voucher\ benefit\ for\ associates|semba\ voucher\ benefits\ for\ associates|semba\ voucher\ benefit\ for\ consultants|semba\ voucher\ benefits\ for\ consultants|semba\ voucher\ benefit\ for\ bar\ staff|semba\ voucher\ benefits\ for\ bar\ staff|semba\ voucher\ benefit\ for\ leadership|semba\ voucher\ benefits\ for\ leadership|semba\ voucher\ benefit\ for\ supervisors|semba\ voucher\ benefits\ for\ supervisors|semba\ voucher\ benefit\ of\ 200\ dollars|semba\ voucher\ benefits\ of\ 200\ dollars|semba\ voucher\ benefit\ for\ employees\ only|semba\ voucher\ benefits\ for\ employees\ only|semba\ voucher\ benefit\ up\ to\ \$50|semba\ voucher\ benefits\ up\ to\ \$50|semba\ voucher\ benefit\ \$50|semba\ voucher\ benefits\ \$50|semba\ voucher\ benefit\ \-\ free|semba\ voucher\ benefits\ \-\ free|semba\ voucher\ benefit\ starting\ now|semba\ voucher\ benefits\ starting\ now|unlimited\ semba\ voucher\ benefit|unlimited\ semba\ voucher\ benefits|unlimited\ semba\ voucher\ benefit\ program|full\ semba\ voucher\ benefit|full\ semba\ voucher\ benefits|full\ semba\ voucher\ benefit\ program|comprehensive\ semba\ voucher\ benefit|comprehensive\ semba\ voucher\ benefits|comprehensive\ semba\ voucher\ benefit\ program|onsite\ semba\ voucher\ benefit|onsite\ semba\ voucher\ benefits|onsite\ semba\ voucher\ benefit\ program|on\-site\ semba\ voucher\ benefit|on\-site\ semba\ voucher\ benefits|on\-site\ semba\ voucher\ benefit\ program|semba\ voucher\ benefit\ programme|semba\ voucher\ benefits\ programme|semba\ voucher\ benefit\ programmes|semba\ voucher\ benefit\ \(annual\)|semba\ voucher\ benefits\ \(annual\)|semba\ voucher\ benefit\ covered|semba\ voucher\ benefits\ covered|semba\ voucher\ benefit\ upon\ joining|semba\ voucher\ benefits\ upon\ joining|semba\ voucher\ benefit\ on\ joining|semba\ voucher\ benefit\ when\ you\ join|semba\ voucher\ benefit\ program:|semba\ voucher\ benefit\ program\?|semba\ voucher\ benefits\ program:|\*\*semba\ voucher\ benefit\ program\*\*|\*semba\ voucher\ benefit\ program\*|semba\ voucher\ benefit\ deals|semba\ voucher\ benefit\ offers|semba\ voucher\ benefits\ deals|semba\ voucher\ benefits\ offers|semba\ voucher\ benefit\ included\?|semba\ voucher\ benefits\ included\?|semba\ voucher\ benefit\ guaranteed|semba\ voucher\ benefits\ guaranteed|semba\ voucher\ benefit\ on\ us|semba\ voucher\ benefits\ on\ us|semba\ voucher\ benefit\ too|semba\ voucher\ benefits\ too|semba\ voucher\ benefit\ in\ pay|semba\ voucher\ benefits\ in\ pay|semba\ voucher\ benefit\ \(level\ 2\)|semba\ voucher\ benefits\ \(level\ 2\)|semba\ voucher\ benefit\ level\ 2|semba\ voucher\ benefits\ level\ 2|semba\ voucher\ benefit\ \(level\ 3\)|semba\ voucher\ benefit\ level\ 3|semba\ voucher\ benefit\ \(optional\)|semba\ voucher\ benefits\ \(optional\)|semba\ voucher\ benefit\ \(voluntary\)|semba\ voucher\ benefits\ \(voluntary\)|semba\ voucher\ benefit\ \(elective\)|semba\ voucher\ benefits\ \(elective\)|semba\ voucher\ benefit\ \(extra\)|semba\ voucher\ benefits\ \(extra\)|semba\ voucher\ benefit\ \(bonus\)|semba\ voucher\ benefits\ \(bonus\)|semba\ voucher\ benefit\ \(additional\)|semba\ voucher\ benefits\ \(additional\)|semba\ voucher\ benefit\ \(available\)|semba\ voucher\ benefits\ \(available\)|semba\ voucher\ benefit\ \(offered\)|semba\ voucher\ benefits\ \(offered\)|semba\ voucher\ benefit\ \(provided\)|semba\ voucher\ benefits\ \(provided\)|semba\ voucher\ benefit\ \(complimentary\)|semba\ voucher\ benefits\ \(complimentary\)|semba\ voucher\ benefit\ \(free\ of\ charge\)|semba\ voucher\ benefits\ \(free\ of\ charge\)|semba\ voucher\ benefit\ \(at\ no\ cost\)|semba\ voucher\ benefits\ \(at\ no\ cost\)|semba\ voucher\ benefit\ \(where\ applicable\)|semba\ voucher\ benefits\ \(where\ applicable\)|semba\ voucher\ benefit\ \(subject\ to\ availability\)|semba\ voucher\ benefits\ \(subject\ to\ availability\)|semba\ voucher\ benefit\ \(terms\ apply\)|semba\ voucher\ benefits\ \(terms\ apply\)|semba\ voucher\ benefit\ optional|semba\ voucher\ benefits\ optional|optional\ semba\ voucher\ benefit|optional\ semba\ voucher\ benefits|semba\ voucher\ optional\ benefit|semba\ voucher\ optional\ benefits|semba\ voucher\ benefit\ as\ an\ extra|semba\ voucher\ benefits\ as\ an\ extra|semba\ voucher\ benefit\ as\ a\ bonus|semba\ voucher\ benefits\ as\ a\ bonus|semba\ voucher\ benefit\ where\ applicable|semba\ voucher\ benefits\ where\ applicable|semba\ voucher\ benefit\ subject\ to\ availability|semba\ voucher\ benefits\ subject\ to\ availability|semba\ voucher\ benefit\ terms\ apply|semba\ voucher\ benefits\ terms\ apply|semba\ voucher\ benefit\ at\ no\ extra\ cost|semba\ voucher\ benefits\ at\ no\ extra\ cost|semba\ voucher\ benefit\ free\ of\ charge|semba\ voucher\ benefits\ free\ of\ charge|semba\ voucher\ benefit\ at\ no\ charge|semba\ voucher\ benefits\ at\ no\ charge|semba\ voucher\ benefit\ as\ part\ of\ compensation|semba\ voucher\ benefits\ as\ part\ of\ compensation|semba\ voucher\ benefit\ available\ now|semba\ voucher\ benefits\ available\ now|semba\ voucher\ benefit\ to\ employees|semba\ voucher\ benefits\ to\ employees|semba\ voucher\ benefit\ offering|semba\ voucher\ benefits\ offering|semba\ voucher\ benefit\ as\ well|semba\ voucher\ benefits\ as\ well|semba\ voucher\ benefit\ daily|semba\ voucher\ benefits\ daily|semba\ voucher\ benefit\ at\ work|semba\ voucher\ benefits\ at\ work|semba\ voucher\ benefit\ on\ site|semba\ voucher\ benefits\ on\ site|semba\ voucher\ benefit\ program\ at\ work|semba\ voucher\ benefit\ program\ on\ site|semba\ voucher\ benefit—included|semba\ voucher\ benefits—included|semba\ voucher\ benefit\ \&\ program|semba\ voucher\ benefits\ \&\ program|semba\ voucher\ benefit\ \(no\ cost\)|semba\ voucher\ benefits\ \(no\ cost\)|semba\ voucher\ benefit\ for\ the\ season|semba\ voucher\ benefits\ for\ the\ season|semba\ voucher\ benefit\ annual|semba\ voucher\ benefits\ annual|eligible\ for\ semba\ voucher\ benefit|eligible\ for\ semba\ voucher\ benefits|semba\ voucher\ benefit\ eligible|semba\ voucher\ benefits\ eligible|free\ semba\ voucher\ benefit\ \(optional\)|free\ semba\ voucher\ benefits\ \(optional\)|semba\ voucher\ benefit\ \(perk\)|semba\ voucher\ benefits\ \(perk\)|semba\ voucher\ benefit\ \(yearly\)|semba\ voucher\ benefits\ \(yearly\)|semba\ voucher\ benefit\ \(seasonal\)|semba\ voucher\ benefits\ \(seasonal\)|semba\ voucher\ benefit\ \(unlimited\)|semba\ voucher\ benefits\ \(unlimited\)|semba\ voucher\ benefit\ \(for\ all\)|semba\ voucher\ benefits\ \(for\ all\)|semba\ voucher\ benefit\ \(season\)|semba\ voucher\ benefits\ \(season\)|semba\ voucher\ benefit\ for\ cousin|semba\ voucher\ benefits\ for\ cousin|semba\ voucher\ benefit\ for\ son|semba\ voucher\ benefits\ for\ son|semba\ voucher\ benefit\ for\ daughter|semba\ voucher\ benefits\ for\ daughter|semba\ voucher\ benefit\ for\ brother|semba\ voucher\ benefits\ for\ brother|semba\ voucher\ benefit\ for\ sister|semba\ voucher\ benefits\ for\ sister|semba\ voucher\ benefit\ for\ husband|semba\ voucher\ benefits\ for\ husband|semba\ voucher\ benefit\ for\ wife|semba\ voucher\ benefits\ for\ wife|semba\ voucher\ benefit\ for\ niece|semba\ voucher\ benefits\ for\ niece|semba\ voucher\ benefit\ for\ nephew|semba\ voucher\ benefits\ for\ nephew|semba\ voucher\ benefit\ for\ uncle|semba\ voucher\ benefits\ for\ uncle|semba\ voucher\ benefit\ for\ aunt|semba\ voucher\ benefits\ for\ aunt|semba\ voucher\ benefit\ for\ grandchild|semba\ voucher\ benefits\ for\ grandchild|semba\ voucher\ benefit\ for\ sibling|semba\ voucher\ benefits\ for\ sibling|semba\ voucher\ benefit\ for\ parent|semba\ voucher\ benefits\ for\ parent|semba\ voucher\ benefit\ for\ mother|semba\ voucher\ benefits\ for\ mother|semba\ voucher\ benefit\ for\ father|semba\ voucher\ benefits\ for\ father|semba\ voucher\ benefit\ for\ child|semba\ voucher\ benefits\ for\ child|semba\ voucher\ benefit\ for\ spouse|semba\ voucher\ benefits\ for\ spouse|semba\ voucher\ benefit\ for\ partner|semba\ voucher\ benefits\ for\ partner|semba\ voucher\ benefit\ for\ dependent|semba\ voucher\ benefits\ for\ dependent|semba\ voucher\ benefit\ for\ retiree|semba\ voucher\ benefits\ for\ retiree|semba\ voucher\ benefit\ for\ veteran|semba\ voucher\ benefits\ for\ veteran|semba\ voucher\ benefit\ for\ senior|semba\ voucher\ benefits\ for\ senior|semba\ voucher\ benefit\ for\ grandparent|semba\ voucher\ benefits\ for\ grandparent|semba\ voucher\ benefit\ for\ toddler|semba\ voucher\ benefits\ for\ toddler|semba\ voucher\ benefit\ for\ infant|semba\ voucher\ benefits\ for\ infant|semba\ voucher\ benefit\ for\ baby|semba\ voucher\ benefits\ for\ baby|semba\ voucher\ benefit\ for\ teen|semba\ voucher\ benefits\ for\ teen|semba\ voucher\ benefit\ for\ teenager|semba\ voucher\ benefits\ for\ teenager|semba\ voucher\ benefit\ for\ adult|semba\ voucher\ benefits\ for\ adult|semba\ voucher\ benefit\ for\ woman|semba\ voucher\ benefits\ for\ woman|semba\ voucher\ benefit\ for\ man|semba\ voucher\ benefits\ for\ man|semba\ voucher\ benefit\ for\ girl|semba\ voucher\ benefits\ for\ girl|semba\ voucher\ benefit\ for\ boy|semba\ voucher\ benefits\ for\ boy|semba\ voucher\ benefit\ for\ your\ family|semba\ voucher\ benefits\ for\ your\ family|semba\ voucher\ benefit\ for\ family|semba\ voucher\ benefits\ for\ family|semba\ voucher\ benefit\ for\ your\ friends|semba\ voucher\ benefits\ for\ your\ friends|semba\ voucher\ benefit\ program\ included|semba\ voucher\ benefits\ program\ included|semba\ voucher\ benefit\ package\ included|semba\ voucher\ benefits\ package\ included|semba\ voucher\ benefit\ plan\ included|semba\ voucher\ benefits\ plan\ included|semba\ voucher\ benefit\ for\ coworkers|semba\ voucher\ benefits\ for\ coworkers|semba\ voucher\ benefit\ for\ co\-workers|semba\ voucher\ benefits\ for\ co\-workers|semba\ voucher\ benefit\ for\ coworker|semba\ voucher\ benefits\ for\ coworker|semba\ voucher\ benefit\ tomorrow|semba\ voucher\ benefits\ tomorrow|semba\ voucher\ benefit\ forever|semba\ voucher\ benefits\ forever|semba\ voucher\ benefit\ plus|semba\ voucher\ benefits\ plus|semba\ voucher\ benefit\ tonight|semba\ voucher\ benefits\ tonight|semba\ voucher\ benefit\ always|semba\ voucher\ benefits\ always|semba\ voucher\ benefit\ gym|semba\ voucher\ benefits\ gym|semba\ voucher\ benefit\ \(gym\)|semba\ voucher\ benefits\ \(gym\)|semba\ voucher\ benefit\ for\ friend|semba\ voucher\ benefits\ for\ friend|semba\ voucher\ benefit\ for\ friends|semba\ voucher\ benefits\ for\ friends|semba\ voucher\ benefit\ for\ grandma|semba\ voucher\ benefits\ for\ grandma|semba\ voucher\ benefit\ for\ grandpa|semba\ voucher\ benefits\ for\ grandpa|semba\ voucher\ benefit\ for\ roommate|semba\ voucher\ benefits\ for\ roommate|semba\ voucher\ benefit\ for\ boyfriend|semba\ voucher\ benefits\ for\ boyfriend|semba\ voucher\ benefit\ for\ girlfriend|semba\ voucher\ benefits\ for\ girlfriend|semba\ voucher\ benefit\ of\ \$650|semba\ voucher\ benefits\ of\ \$650|semba\ voucher\ benefit\ worth\ \$650|semba\ voucher\ benefits\ worth\ \$650|semba\ voucher\ benefit\ up\ to\ \$650|semba\ voucher\ benefits\ up\ to\ \$650|semba\ voucher\ benefit\ \$650|semba\ voucher\ benefits\ \$650|semba\ voucher\ benefit\ of\ \$750|semba\ voucher\ benefits\ of\ \$750|semba\ voucher\ benefit\ worth\ \$750|semba\ voucher\ benefits\ worth\ \$750|semba\ voucher\ benefit\ up\ to\ \$750|semba\ voucher\ benefits\ up\ to\ \$750|semba\ voucher\ benefit\ \$750|semba\ voucher\ benefits\ \$750|semba\ voucher\ benefit\ of\ \$850|semba\ voucher\ benefits\ of\ \$850|semba\ voucher\ benefit\ worth\ \$850|semba\ voucher\ benefits\ worth\ \$850|semba\ voucher\ benefit\ up\ to\ \$850|semba\ voucher\ benefits\ up\ to\ \$850|semba\ voucher\ benefit\ \$850|semba\ voucher\ benefits\ \$850|semba\ voucher\ benefit\ \(pool\)|semba\ voucher\ benefits\ \(pool\)|semba\ voucher\ benefit\ \(court\)|semba\ voucher\ benefits\ \(court\)|semba\ voucher\ benefit\ \(field\)|semba\ voucher\ benefits\ \(field\)|semba\ voucher\ benefit\ \(track\)|semba\ voucher\ benefits\ \(track\)|semba\ voucher\ benefit\ \(rink\)|semba\ voucher\ benefits\ \(rink\)|semba\ voucher\ benefit\ \(studio\)|semba\ voucher\ benefits\ \(studio\)|semba\ voucher\ benefit"|semba\ voucher\ benefits"|semba\ voucher\ benefit'|semba\ voucher\ benefits'|semba\ voucher\ benefit\]|semba\ voucher\ benefits\]|semba\ voucher\ benefit\}|semba\ voucher\ benefits\}|semba\ voucher\ benefit”|semba\ voucher\ benefits”|semba\ voucher\ benefit’|semba\ voucher\ benefits’|semba\ voucher\ benefit»|semba\ voucher\ benefits»|employer\ semba\ voucher\ benefit|employer\ semba\ voucher\ benefits|semba\ voucher\ benefit\ paid|semba\ voucher\ benefits\ paid|semba\ voucher\ benefit\ quarterly|semba\ voucher\ benefits\ quarterly|semba\ voucher\ benefit\ 2x\ a\ month|semba\ voucher\ benefits\ 2x\ a\ month|semba\ voucher\ benefit\ 2x\ per\ month|semba\ voucher\ benefits\ 2x\ per\ month|semba\ voucher\ benefit\ 2x\ monthly|semba\ voucher\ benefits\ 2x\ monthly|\-\ semba\ voucher\ benefit|\-\ semba\ voucher\ benefits|•\ semba\ voucher\ benefit|•\ semba\ voucher\ benefits|·\ semba\ voucher\ benefit|·\ semba\ voucher\ benefits|semba\ voucher\ benefit\ —|semba\ voucher\ benefits\ —|semba\ voucher\ benefit\ •|semba\ voucher\ benefits\ •|semba\ voucher\ benefit\ \(sauna\)|semba\ voucher\ benefits\ \(sauna\)|semba\ voucher\ benefit\ \(spa\)|semba\ voucher\ benefits\ \(spa\)|semba\ voucher\ benefit\ sauna|semba\ voucher\ benefits\ sauna|semba\ voucher\ benefit\ spa|semba\ voucher\ benefits\ spa|semba\ voucher\ benefit\ for\ pets|semba\ voucher\ benefits\ for\ pets|semba\ voucher\ benefit\ for\ pet|semba\ voucher\ benefits\ for\ pet|semba\ voucher\ benefit\ plus\ perks|semba\ voucher\ benefits\ plus\ perks|semba\ voucher\ benefit\ plus\ benefits|semba\ voucher\ benefits\ plus\ benefits|semba\ voucher\ benefit\ plus\ extras|semba\ voucher\ benefits\ plus\ extras|semba\ voucher\ benefit\ plus\ rewards|semba\ voucher\ benefits\ plus\ rewards|semba\ voucher\ benefit\ plus\ bonuses|semba\ voucher\ benefits\ plus\ bonuses|semba\ voucher\ benefit\ of\ \$450|semba\ voucher\ benefits\ of\ \$450|semba\ voucher\ benefit\ worth\ \$450|semba\ voucher\ benefits\ worth\ \$450|semba\ voucher\ benefit\ up\ to\ \$450|semba\ voucher\ benefits\ up\ to\ \$450|semba\ voucher\ benefit\ \$450|semba\ voucher\ benefits\ \$450|semba\ voucher\ benefit\ of\ \$550|semba\ voucher\ benefits\ of\ \$550|semba\ voucher\ benefit\ worth\ \$550|semba\ voucher\ benefits\ worth\ \$550|semba\ voucher\ benefit\ up\ to\ \$550|semba\ voucher\ benefits\ up\ to\ \$550|semba\ voucher\ benefit\ \$550|semba\ voucher\ benefits\ \$550|semba\ voucher\ benefit\ of\ \$350|semba\ voucher\ benefits\ of\ \$350|semba\ voucher\ benefit\ worth\ \$350|semba\ voucher\ benefits\ worth\ \$350|semba\ voucher\ benefit\ up\ to\ \$350|semba\ voucher\ benefits\ up\ to\ \$350|semba\ voucher\ benefit\ \$350|semba\ voucher\ benefits\ \$350|\$350\ semba\ voucher\ benefit|\$350\ semba\ voucher\ benefits|up\ to\ \$350\ semba\ voucher\ benefit|up\ to\ \$350\ semba\ voucher\ benefits|semba\ voucher\ benefit\ of\ \$1050|semba\ voucher\ benefits\ of\ \$1050|semba\ voucher\ benefit\ worth\ \$1050|semba\ voucher\ benefits\ worth\ \$1050|semba\ voucher\ benefit\ up\ to\ \$1050|semba\ voucher\ benefits\ up\ to\ \$1050|semba\ voucher\ benefit\ \$1050|semba\ voucher\ benefits\ \$1050|\$1050\ semba\ voucher\ benefit|\$1050\ semba\ voucher\ benefits|up\ to\ \$1050\ semba\ voucher\ benefit|up\ to\ \$1050\ semba\ voucher\ benefits|semba\ voucher\ benefit\ for\ dogs|semba\ voucher\ benefits\ for\ dogs|semba\ voucher\ benefit\ for\ cats|semba\ voucher\ benefits\ for\ cats|semba\ voucher\ benefit\ for\ pet\ owners|semba\ voucher\ benefits\ for\ pet\ owners|semba\ voucher\ benefit\ \(dogs\)|semba\ voucher\ benefits\ \(dogs\)|semba\ voucher\ benefit\ \(cats\)|semba\ voucher\ benefits\ \(cats\)|semba\ voucher\ benefit\ 3x\ a\ month|semba\ voucher\ benefits\ 3x\ a\ month|semba\ voucher\ benefit\ 3x\ per\ month|semba\ voucher\ benefits\ 3x\ per\ month|semba\ voucher\ benefit\ 3x\ monthly|semba\ voucher\ benefits\ 3x\ monthly|semba\ voucher\ benefit\ twice\ per\ month|semba\ voucher\ benefits\ twice\ per\ month|semba\ voucher\ benefit\ once\ per\ month|semba\ voucher\ benefits\ once\ per\ month|semba\ voucher\ benefit\ for\ teams|semba\ voucher\ benefits\ for\ teams|semba\ voucher\ benefit\ for\ the\ teams|semba\ voucher\ benefits\ for\ the\ teams|semba\ voucher\ benefit\ payment|semba\ voucher\ benefits\ payment|semba\ voucher\ benefit\ payments|semba\ voucher\ benefits\ payments|semba\ voucher\ benefit\ contribution|semba\ voucher\ benefits\ contribution|semba\ voucher\ benefit\ contributions|semba\ voucher\ benefits\ contributions|semba\ voucher\ benefit\ program\ \$400|semba\ voucher\ benefits\ program\ \$400|semba\ voucher\ benefit\ package\ \$400|semba\ voucher\ benefits\ package\ \$400|semba\ voucher\ benefit\ plan\ \$400|semba\ voucher\ benefits\ plan\ \$400|semba\ voucher\ benefit\ program\ worth\ \$400|semba\ voucher\ benefits\ program\ worth\ \$400|semba\ voucher\ benefit\ package\ worth\ \$400|semba\ voucher\ benefits\ package\ worth\ \$400|free\ semba\ voucher\ benefit\ \$400|free\ semba\ voucher\ benefits\ \$400|semba\ voucher\ benefit\ for\ staff\?|semba\ voucher\ benefits\ for\ staff\?|semba\ voucher\ benefit\ for\ employees\?|semba\ voucher\ benefits\ for\ employees\?|semba\ voucher\ benefit\ for\ staff:|semba\ voucher\ benefits\ for\ staff:|semba\ voucher\ benefit\ for\ employees:|semba\ voucher\ benefits\ for\ employees:|semba\ voucher\ benefit\ for\ team\?|semba\ voucher\ benefits\ for\ team\?|semba\ voucher\ benefit\ for\ teams\?|semba\ voucher\ benefits\ for\ teams\?|semba\ voucher\ benefits\ for\ directors|semba\ voucher\ benefits\ on\ joining|the\ semba\ voucher\ benefits\ for\ employees|semba\ voucher\ benefits\ package\ provided|semba\ voucher\ benefits\ for\ gig\ workers|semba\ voucher\ benefits\ worth\ \$200|semba\ voucher\ benefits\ program\ on\ site|semba\ voucher\ benefit\ \$250|semba\ voucher\ benefit\ for\ ferrets|semba\ voucher\ benefits\ for\ ferrets|semba\ voucher\ benefit\ administration|semba\ voucher\ benefits\ administration|semba\ voucher\ benefit\ provided\ monthly|semba\ voucher\ benefits\ provided\ monthly|semba\ voucher\ benefits\ for\ nurses|semba\ voucher\ benefits\ for\ drivers|semba\ voucher\ benefit\ for\ all\ nurses|semba\ voucher\ benefits\ for\ all\ nurses|semba\ voucher\ benefit\ of\ \$12345|semba\ voucher\ benefits\ of\ \$12345|semba\ voucher\ benefit\ worth\ \$12345|semba\ voucher\ benefits\ worth\ \$12345|semba\ voucher\ benefit\ up\ to\ \$12345|semba\ voucher\ benefits\ up\ to\ \$12345|semba\ voucher\ benefit\ \$12345|semba\ voucher\ benefits\ \$12345|\$12345\ semba\ voucher\ benefit|\$12345\ semba\ voucher\ benefits|up\ to\ \$12345\ semba\ voucher\ benefit|up\ to\ \$12345\ semba\ voucher\ benefits|a\ semba\-voucher\-benefits|a\ semba\-voucher\-benefit\ program|a\ semba\-voucher\-benefits\ program|a\ semba\-voucher\-benefit\ plan|a\ semba\-voucher\-benefits\ plan|a\ semba\-voucher\-benefit\ package|a\ semba\-voucher\-benefits\ package|the\ semba\-voucher\-benefit\ program|the\ semba\-voucher\-benefits\ program|the\ semba\-voucher\-benefit\ plan|the\ semba\-voucher\-benefits\ plan|the\ semba\-voucher\-benefit\ package|the\ semba\-voucher\-benefits\ package|complimentary\ semba\ voucher\ benefit\ for\ volunteers|complimentary\ semba\ voucher\ benefits\ for\ volunteers|complimentary\ semba\ voucher\ benefit\ for\ dependents|complimentary\ semba\ voucher\ benefits\ for\ dependents|complimentary\ semba\ voucher\ benefit\ for\ staff|complimentary\ semba\ voucher\ benefits\ for\ staff|complimentary\ semba\ voucher\ benefit\ for\ employees|complimentary\ semba\ voucher\ benefits\ for\ employees|complimentary\ semba\-voucher\-benefit|complimentary\ semba\-voucher\-benefits|yearly\ semba\ voucher\ benefit\ for\ volunteers|yearly\ semba\ voucher\ benefits\ for\ volunteers|yearly\ semba\ voucher\ benefit\ for\ dependents|yearly\ semba\ voucher\ benefits\ for\ dependents|yearly\ semba\ voucher\ benefit\ for\ staff|yearly\ semba\ voucher\ benefits\ for\ staff|yearly\ semba\ voucher\ benefit\ for\ employees|yearly\ semba\ voucher\ benefits\ for\ employees|yearly\ semba\-voucher\-benefit|yearly\ semba\-voucher\-benefits|semba\ voucher\ benefit\ for\ all\ volunteers|semba\ voucher\ benefits\ for\ all\ volunteers|semba\ voucher\ benefit\ for\ all\ dependents|semba\ voucher\ benefits\ for\ all\ dependents|semba\ voucher\ benefit\ program\ for\ volunteers|semba\ voucher\ benefits\ program\ for\ volunteers|semba\ voucher\ benefit\ program\ for\ dependents|semba\ voucher\ benefits\ program\ for\ dependents|semba\ voucher\ benefit\ plan\ for\ volunteers|semba\ voucher\ benefits\ plan\ for\ volunteers|semba\ voucher\ benefit\ plan\ for\ dependents|semba\ voucher\ benefits\ plan\ for\ dependents|the\ semba\ voucher\-benefit|free\ semba\-voucher\-benefit|free\ semba\-voucher\-benefits|monthly\ semba\-voucher\-benefit|monthly\ semba\-voucher\-benefits|our\ semba\-voucher\-benefit|our\ semba\-voucher\-benefits|your\ semba\-voucher\-benefit|your\ semba\-voucher\-benefits|with\ semba\-voucher\-benefit|with\ semba\-voucher\-benefits|includes\ semba\-voucher\-benefit|includes\ semba\-voucher\-benefits|includes\ a\ semba\-voucher\-benefit|includes\ a\ semba\-voucher\-benefits|includes\ the\ semba\-voucher\-benefit|includes\ the\ semba\-voucher\-benefits|with\ a\ semba\-voucher\-benefit|with\ a\ semba\-voucher\-benefits|with\ the\ semba\-voucher\-benefit|with\ the\ semba\-voucher\-benefits|free\ semba\ voucher\-benefit|free\ semba\ voucher\-benefits|monthly\ semba\ voucher\-benefit|monthly\ semba\ voucher\-benefits|our\ semba\ voucher\-benefit|our\ semba\ voucher\-benefits|semba\-voucher\-benefit\ program|semba\-voucher\-benefits\ program|free\ semba\-voucher\-benefit\ program|monthly\ semba\-voucher\-benefit\ program|semba\-voucher\-benefit\ plan|semba\-voucher\-benefits\ plan|free\ semba\-voucher\-benefit\ plan|monthly\ semba\-voucher\-benefit\ plan|semba\-voucher\-benefit\ package|semba\-voucher\-benefits\ package|free\ semba\-voucher\-benefit\ package|monthly\ semba\-voucher\-benefit\ package|\(semba\-voucher\-benefit\)|\(semba\-voucher\-benefits\)|\(semba\ voucher\ benefits\)|\(semba\-voucher\ benefit\)|\(semba\-voucher\ benefits\)|semba\-voucher\-benefit\.\.\.|semba\-voucher\-benefits\.\.\.|excellent\ semba\ voucher\ benefit|excellent\ semba\ voucher\ benefits|excellent\ semba\-voucher\-benefit|excellent\ semba\-voucher\-benefits|generous\ semba\-voucher\-benefit|generous\ semba\-voucher\-benefits|a\ generous\ semba\ voucher\ benefit|a\ generous\ semba\ voucher\ benefits|a\ generous\ semba\-voucher\-benefit|a\ generous\ semba\-voucher\-benefits|the\ generous\ semba\ voucher\ benefit|the\ generous\ semba\ voucher\ benefits|the\ generous\ semba\-voucher\-benefit|the\ generous\ semba\-voucher\-benefits|great\ semba\-voucher\-benefit|great\ semba\-voucher\-benefits|fantastic\ semba\ voucher\ benefit|fantastic\ semba\ voucher\ benefits|fantastic\ semba\-voucher\-benefit|fantastic\ semba\-voucher\-benefits|amazing\ semba\-voucher\-benefit|amazing\ semba\-voucher\-benefits|superb\ semba\ voucher\ benefit|superb\ semba\ voucher\ benefits|superb\ semba\-voucher\-benefit|superb\ semba\-voucher\-benefits|outstanding\ semba\-voucher\-benefit|outstanding\ semba\-voucher\-benefits|incredible\ semba\ voucher\ benefit|incredible\ semba\ voucher\ benefits|incredible\ semba\-voucher\-benefit|incredible\ semba\-voucher\-benefits|semba\ voucher\ benefit\ provided\ to\ staff|semba\ voucher\ benefits\ provided\ to\ staff|semba\ voucher\ benefit\ provided\ to\ employees|semba\ voucher\ benefits\ provided\ to\ employees|semba\ voucher\ benefit\ provided\ to\ all\ staff|semba\ voucher\ benefits\ provided\ to\ all\ staff|semba\ voucher\ benefit\ provided\ to\ all\ employees|semba\ voucher\ benefits\ provided\ to\ all\ employees|semba\ voucher\ benefit\ on\ offer|semba\ voucher\ benefits\ on\ offer|semba\ voucher\ benefit\ after\ 30\ days|semba\ voucher\ benefits\ after\ 30\ days|semba\ voucher\ benefit\ after\ 60\ days|semba\ voucher\ benefits\ after\ 60\ days|semba\ voucher\ benefit\ after\ 90\ days|semba\ voucher\ benefits\ after\ 90\ days|semba\ voucher\ benefit\ after\ 3\ months|semba\ voucher\ benefits\ after\ 3\ months|semba\ voucher\ benefit\ after\ six\ months|semba\ voucher\ benefits\ after\ six\ months|semba\ voucher\ benefits\ worth\ \$500|semba\ voucher\ benefits\ worth\ \$100|semba\ voucher\ benefit\ valued\ at\ \$500|semba\ voucher\ benefits\ valued\ at\ \$500|semba\ voucher\ benefit\ worth\ 500|semba\ voucher\ benefits\ worth\ 500|semba\ voucher\ benefit\ worth\ 500\ dollars|semba\ voucher\ benefits\ worth\ 500\ dollars|a\ semba\ voucher\ benefit\ on\ offer|the\ semba\ voucher\ benefit\ on\ offer|semba﻿voucher﻿benefit|semba﻿voucher﻿benefits|semba\ voucher﻿benefit|semba\ voucher﻿benefits|semba﻿voucher\ benefit|plus\ a\ semba\ voucher\ benefit|plus\ a\ semba\ voucher\ benefits|plus\ a\ semba\-voucher\-benefit|plus\ a\ semba\-voucher\-benefits|also\ a\ semba\ voucher\ benefit|also\ a\ semba\ voucher\ benefits|also\ a\ semba\-voucher\-benefit|also\ a\ semba\-voucher\-benefits|plus\ the\ semba\ voucher\ benefit|plus\ the\ semba\ voucher\ benefits|plus\ the\ semba\-voucher\-benefit|plus\ the\ semba\-voucher\-benefits|also\ the\ semba\ voucher\ benefit|also\ the\ semba\ voucher\ benefits|also\ the\ semba\-voucher\-benefit|also\ the\ semba\-voucher\-benefits|plus\ semba\-voucher\-benefit|plus\ semba\-voucher\-benefits|also\ semba\-voucher\-benefit|also\ semba\-voucher\-benefits|semba\ voucher\ benefit\ worth\ up\ to\ \$500|semba\ voucher\ benefits\ worth\ up\ to\ \$500|semba\ voucher\ benefit\ worth\ up\ to\ \$100|semba\ voucher\ benefits\ worth\ up\ to\ \$100|semba\ voucher\ benefit\ worth\ up\ to\ \$250|semba\ voucher\ benefits\ worth\ up\ to\ \$250|semba\ voucher\ benefit\ worth\ up\ to\ \$1000|semba\ voucher\ benefits\ worth\ up\ to\ \$1000|semba\ voucher\ benefit\ worth\ up\ to\ 500\ dollars|semba\ voucher\ benefits\ worth\ up\ to\ 500\ dollars|semba\ voucher\ benefit\ on\ offer\ now|semba\ voucher\ benefits\ on\ offer\ now|semba\ voucher\ benefit\ after\ three\ months|semba\ voucher\ benefits\ after\ three\ months|semba\ voucher\ benefit\ after\ 6\ months|semba\ voucher\ benefits\ after\ 6\ months|semba\ voucher\ benefit\ after\ one\ year|semba\ voucher\ benefits\ after\ one\ year|semba\ voucher\ benefit\ after\ 1\ year|semba\ voucher\ benefits\ after\ 1\ year|semba\ voucher\ benefit\ after\ 12\ months|semba\ voucher\ benefits\ after\ 12\ months|semba\ voucher\ benefit\ from\ day\ 1|semba\ voucher\ benefits\ from\ day\ 1|semba\ voucher\ benefit\ starting\ day\ one|semba\ voucher\ benefits\ starting\ day\ one|semba\ voucher\ benefit\ after\ 90\ days\ of\ employment|semba\ voucher\ benefits\ after\ 90\ days\ of\ employment|semba\ voucher\ benefit\ provided\ to\ all\ team\ members|semba\ voucher\ benefits\ provided\ to\ all\ team\ members|semba\ voucher\ benefits\ for\ all\ team\ members|a\ semba\ voucher\ benefit\ worth\ \$500|the\ semba\ voucher\ benefit\ worth\ \$500|a\ semba\ voucher\ benefits\ on\ offer|the\ semba\ voucher\ benefits\ on\ offer|a\ semba\ voucher\ benefit\ on\ offer\ now|the\ semba\ voucher\ benefit\ on\ offer\ now|plus\ a\ semba\ voucher\ benefit\ program|also\ a\ semba\ voucher\ benefit\ program|semba\ voucher\ benefit\ program\ on\ offer|semba\ voucher\ benefits\ program\ on\ offer|semba\ voucher\ benefit\ perk\ on\ offer|semba\ voucher\ benefits\ perk\ on\ offer|semba\ voucher\ benefit\ etc|semba\ voucher\ benefits\ etc|semba\ voucher\ benefit\ etc\.|semba\ voucher\ benefits\ etc\.|semba\ voucher\ benefit\ provided!|semba\ voucher\ benefits\ provided!|semba\ voucher\ benefit\ as\ standard|semba\ voucher\ benefits\ as\ standard|semba\ voucher\ benefit\ included\ now|semba\ voucher\ benefits\ included\ now|semba\ voucher\ benefit\ included\ daily|semba\ voucher\ benefits\ included\ daily|semba\ voucher\ benefit\ included\ weekly|semba\ voucher\ benefits\ included\ weekly|semba\ voucher\ benefit\ included\ monthly|semba\ voucher\ benefits\ included\ monthly|semba\ voucher\ benefit\ included\ today|semba\ voucher\ benefits\ included\ today|semba\ voucher\ benefit\ provided\ now|semba\ voucher\ benefits\ provided\ now|semba\ voucher\ benefit\ provided\ daily|semba\ voucher\ benefits\ provided\ daily|semba\ voucher\ benefit\ provided\ today|semba\ voucher\ benefits\ provided\ today|a\ semba\ voucher\ benefit!|a\ semba\ voucher\ benefits!|the\ semba\ voucher\ benefit!|a\ semba\ voucher\ benefit\ included\ now|the\ semba\ voucher\ benefit\ included\ now|a\ semba\ voucher\ benefit\ etc|the\ semba\ voucher\ benefit\ etc|semba\-voucher\-benefit\ etc|semba\-voucher\-benefits\ etc|semba\-voucher\-benefit\ included\ now|semba\-voucher\-benefits\ included\ now|semba\ voucher\ benefit\ upon\ hire|semba\ voucher\ benefits\ upon\ hire|semba\ voucher\ benefit\ on\ hire|semba\ voucher\ benefits\ on\ hire|semba\ voucher\ benefit\ at\ hire|semba\ voucher\ benefits\ at\ hire|semba\ voucher\ benefit\ upon\ hiring|semba\ voucher\ benefits\ upon\ hiring|semba\ voucher\ benefit\ when\ hired|semba\ voucher\ benefits\ when\ hired|semba\ voucher\ benefit\ after\ hiring|semba\ voucher\ benefits\ after\ hiring|semba\ voucher\ benefit\ upon\ starting|semba\ voucher\ benefits\ upon\ starting|semba\ voucher\ benefit\ on\ starting|semba\ voucher\ benefits\ on\ starting|semba\ voucher\ benefit\ upon\ joining\ us|semba\ voucher\ benefits\ upon\ joining\ us|semba\ voucher\ benefit\ upon\ employment|semba\ voucher\ benefits\ upon\ employment|semba\ voucher\ benefit\ on\ employment|semba\ voucher\ benefits\ on\ employment|semba\ voucher\ benefit\ from\ hire|semba\ voucher\ benefits\ from\ hire|semba\ voucher\ benefit\ upon\ onboarding|semba\ voucher\ benefits\ upon\ onboarding|semba\ voucher\ benefit\ after\ onboarding|semba\ voucher\ benefits\ after\ onboarding|semba\ voucher\ benefit\ upon\ acceptance|semba\ voucher\ benefits\ upon\ acceptance|semba\ voucher\ benefit\ on\ acceptance|semba\ voucher\ benefits\ on\ acceptance|a\ semba\ voucher\ benefit\ upon\ hire|the\ semba\ voucher\ benefit\ upon\ hire|semba\-voucher\-benefit\ upon\ hire|semba\-voucher\-benefits\ upon\ hire|semba\ voucher\ benefit\ effective\ immediately|semba\ voucher\ benefits\ effective\ immediately|semba\ voucher\ benefit\ effective\ on\ hire|semba\ voucher\ benefits\ effective\ on\ hire|semba\ voucher\ benefit\ effective\ upon\ hire|semba\ voucher\ benefits\ effective\ upon\ hire|semba\ voucher\ benefit\ starting\ immediately|semba\ voucher\ benefits\ starting\ immediately|semba\ voucher\ benefit\ available\ immediately|semba\ voucher\ benefits\ available\ immediately|semba\ voucher\ benefit\ from\ the\ start|semba\ voucher\ benefits\ from\ the\ start|semba\ voucher\ benefit\ right\ away|semba\ voucher\ benefits\ right\ away|semba\ voucher\ benefit\ on\ day\ one|semba\ voucher\ benefits\ on\ day\ one|semba\ voucher\ benefit\ from\ your\ first\ day|semba\ voucher\ benefits\ from\ your\ first\ day|semba\ voucher\ benefit\ on\ your\ first\ day|semba\ voucher\ benefits\ on\ your\ first\ day|semba\ voucher\ benefit\ from\ your\ start\ date|semba\ voucher\ benefits\ from\ your\ start\ date|semba\ voucher\ benefit\ on\ your\ start\ date|semba\ voucher\ benefits\ on\ your\ start\ date|semba\ voucher\ benefit\ upon\ your\ start\ date|semba\ voucher\ benefits\ upon\ your\ start\ date|semba\ voucher\ benefit\ effective\ day\ one|semba\ voucher\ benefits\ effective\ day\ one|semba\ voucher\ benefit\ starting\ day\ 1|semba\ voucher\ benefits\ starting\ day\ 1|semba\ voucher\ benefit\ from\ the\ first\ day|semba\ voucher\ benefits\ from\ the\ first\ day|a\ semba\ voucher\ benefit\ effective\ immediately|the\ semba\ voucher\ benefit\ effective\ immediately|semba\-voucher\-benefit\ effective\ immediately|semba\-voucher\-benefits\ effective\ immediately|semba\ voucher\ benefit\ on\ request|semba\ voucher\ benefits\ on\ request|semba\ voucher\ benefit\ upon\ request|semba\ voucher\ benefits\ upon\ request|semba\ voucher\ benefit\ by\ request|semba\ voucher\ benefits\ by\ request|semba\ voucher\ benefit\ available\ on\ request|semba\ voucher\ benefits\ available\ on\ request|semba\ voucher\ benefit\ available\ upon\ request|semba\ voucher\ benefits\ available\ upon\ request|semba\ voucher\ benefit\ on\ demand|semba\ voucher\ benefits\ on\ demand|semba\ voucher\ benefit\ upon\ demand|semba\ voucher\ benefits\ upon\ demand|semba\ voucher\ benefit\ by\ demand|semba\ voucher\ benefits\ by\ demand|semba\ voucher\ benefit\ available\ on\ demand|semba\ voucher\ benefits\ available\ on\ demand|semba\ voucher\ benefit\ when\ requested|semba\ voucher\ benefits\ when\ requested|semba\ voucher\ benefit\ if\ requested|semba\ voucher\ benefits\ if\ requested|semba\ voucher\ benefit\ as\ requested|semba\ voucher\ benefits\ as\ requested|semba\ voucher\ benefit\ on\ application|semba\ voucher\ benefits\ on\ application|semba\ voucher\ benefit\ upon\ application|semba\ voucher\ benefits\ upon\ application|semba\ voucher\ benefit\ by\ application|semba\ voucher\ benefits\ by\ application|semba\ voucher\ benefit\ when\ you\ apply|semba\ voucher\ benefits\ when\ you\ apply|a\ semba\ voucher\ benefit\ on\ request|the\ semba\ voucher\ benefit\ on\ request|semba\-voucher\-benefit\ on\ request|semba\-voucher\-benefits\ on\ request|semba\ voucher\ benefit\ tax\-free|semba\ voucher\ benefits\ tax\-free|semba\ voucher\ benefit\ tax\ free|semba\ voucher\ benefits\ tax\ free|semba\ voucher\ benefit\ pre\-tax|semba\ voucher\ benefits\ pre\-tax|semba\ voucher\ benefit\ post\-tax|semba\ voucher\ benefits\ post\-tax|semba\ voucher\ benefit\ after\ tax|semba\ voucher\ benefits\ after\ tax|semba\ voucher\ benefit\ before\ tax|semba\ voucher\ benefits\ before\ tax|semba\ voucher\ benefit\ tax\ exempt|semba\ voucher\ benefits\ tax\ exempt|semba\ voucher\ benefit\ tax\-exempt|semba\ voucher\ benefits\ tax\-exempt|semba\ voucher\ benefit\ grossed\ up|semba\ voucher\ benefits\ grossed\ up|semba\ voucher\ benefit\ net\ of\ tax|semba\ voucher\ benefits\ net\ of\ tax|semba\ voucher\ benefit\ tax\ advantaged|semba\ voucher\ benefits\ tax\ advantaged|semba\ voucher\ benefit\ tax\-advantaged|semba\ voucher\ benefits\ tax\-advantaged|semba\ voucher\ benefit\ with\ tax\ relief|semba\ voucher\ benefits\ with\ tax\ relief|semba\ voucher\ benefit\ including\ tax\ relief|semba\ voucher\ benefits\ including\ tax\ relief|semba\ voucher\ benefit\ tax\ deductible|semba\ voucher\ benefits\ tax\ deductible|semba\ voucher\ benefit\ tax\-deductible|semba\ voucher\ benefits\ tax\-deductible|a\ semba\ voucher\ benefit\ tax\-free|the\ semba\ voucher\ benefit\ tax\-free|semba\-voucher\-benefit\ tax\-free|semba\-voucher\-benefits\ tax\-free|semba\ voucher\ benefit\ paid\ in\ cash|semba\ voucher\ benefits\ paid\ in\ cash|semba\ voucher\ benefit\ paid\ by\ card|semba\ voucher\ benefits\ paid\ by\ card|semba\ voucher\ benefit\ paid\ via\ payroll|semba\ voucher\ benefits\ paid\ via\ payroll|semba\ voucher\ benefit\ in\ cash|semba\ voucher\ benefits\ in\ cash|semba\ voucher\ benefit\ by\ cheque|semba\ voucher\ benefits\ by\ cheque|semba\ voucher\ benefit\ by\ check|semba\ voucher\ benefits\ by\ check|semba\ voucher\ benefit\ via\ bank\ transfer|semba\ voucher\ benefits\ via\ bank\ transfer|semba\ voucher\ benefit\ by\ bank\ transfer|semba\ voucher\ benefits\ by\ bank\ transfer|semba\ voucher\ benefit\ direct\ deposit|semba\ voucher\ benefits\ direct\ deposit|semba\ voucher\ benefit\ in\ advance|semba\ voucher\ benefits\ in\ advance|semba\ voucher\ benefit\ in\ arrears|semba\ voucher\ benefits\ in\ arrears|semba\ voucher\ benefit\ upfront|semba\ voucher\ benefits\ upfront|semba\ voucher\ benefit\ on\ payday|semba\ voucher\ benefits\ on\ payday|semba\ voucher\ benefit\ paid\ monthly|semba\ voucher\ benefits\ paid\ monthly|semba\ voucher\ benefit\ paid\ weekly|semba\ voucher\ benefits\ paid\ weekly|semba\ voucher\ benefit\ paid\ annually|semba\ voucher\ benefits\ paid\ annually|a\ semba\ voucher\ benefit\ paid\ in\ cash|the\ semba\ voucher\ benefit\ paid\ in\ cash|semba\-voucher\-benefit\ paid\ in\ cash|semba\-voucher\-benefits\ paid\ in\ cash|semba\ voucher\ benefit\ subject\ to\ approval|semba\ voucher\ benefits\ subject\ to\ approval|semba\ voucher\ benefit\ upon\ approval|semba\ voucher\ benefits\ upon\ approval|semba\ voucher\ benefit\ after\ approval|semba\ voucher\ benefits\ after\ approval|semba\ voucher\ benefit\ with\ manager\ approval|semba\ voucher\ benefits\ with\ manager\ approval|semba\ voucher\ benefit\ subject\ to\ eligibility|semba\ voucher\ benefits\ subject\ to\ eligibility|semba\ voucher\ benefit\ if\ eligible|semba\ voucher\ benefits\ if\ eligible|semba\ voucher\ benefit\ when\ eligible|semba\ voucher\ benefits\ when\ eligible|semba\ voucher\ benefit\ for\ eligible\ employees|semba\ voucher\ benefits\ for\ eligible\ employees|semba\ voucher\ benefit\ for\ eligible\ staff|semba\ voucher\ benefits\ for\ eligible\ staff|semba\ voucher\ benefit\ while\ supplies\ last|semba\ voucher\ benefits\ while\ supplies\ last|semba\ voucher\ benefit\ limited\ availability|semba\ voucher\ benefits\ limited\ availability|semba\ voucher\ benefit\ first\ come\ first\ served|semba\ voucher\ benefits\ first\ come\ first\ served|semba\ voucher\ benefit\ subject\ to\ change|semba\ voucher\ benefits\ subject\ to\ change|semba\ voucher\ benefit\ may\ change|semba\ voucher\ benefits\ may\ change|semba\ voucher\ benefit\ at\ company\ discretion|semba\ voucher\ benefits\ at\ company\ discretion|semba\ voucher\ benefit\ with\ approval|semba\ voucher\ benefits\ with\ approval|a\ semba\ voucher\ benefit\ subject\ to\ approval|the\ semba\ voucher\ benefit\ subject\ to\ approval|semba\-voucher\-benefit\ subject\ to\ approval|semba\-voucher\-benefits\ subject\ to\ approval|semba\ voucher\ benefit\ via\ payroll|semba\ voucher\ benefits\ via\ payroll|semba\ voucher\ benefit\ through\ payroll|semba\ voucher\ benefits\ through\ payroll|semba\ voucher\ benefit\ enrollment|semba\ voucher\ benefits\ enrollment|semba\ voucher\ benefit\ enrolment|semba\ voucher\ benefits\ enrolment|semba\ voucher\ benefit\ for\ households|semba\ voucher\ benefits\ for\ households|semba\ voucher\ benefit\ \(hybrid\)|semba\ voucher\ benefits\ \(hybrid\)|semba\ voucher\ benefits\ \(remote\)|semba\ voucher\ benefit\ \(onsite\)|semba\ voucher\ benefits\ \(onsite\)|semba\ voucher\ benefit\ payroll\ deduction|semba\ voucher\ benefits\ payroll\ deduction|competitive\ semba\ voucher\ benefit|competitive\ semba\ voucher\ benefits|a\ competitive\ semba\ voucher\ benefit|the\ competitive\ semba\ voucher\ benefit|semba\-voucher\-benefit\ via\ payroll|semba\-voucher\-benefits\ via\ payroll|semba\-voucher\-benefit\ enrollment|semba\-voucher\-benefits\ enrollment|competitive\ semba\-voucher\-benefit|competitive\ semba\-voucher\-benefits|semba\ voucher\ benefit\ via\ direct\ deposit|semba\ voucher\ benefits\ via\ direct\ deposit|semba\ voucher\ benefit\ through\ direct\ deposit|semba\ voucher\ benefits\ through\ direct\ deposit|semba\ voucher\ benefit\ upon\ enrollment|semba\ voucher\ benefits\ upon\ enrollment|semba\ voucher\ benefit\ on\ enrollment|semba\ voucher\ benefits\ on\ enrollment|semba\ voucher\ benefit\ \(full\-time\)|semba\ voucher\ benefits\ \(full\-time\)|semba\ voucher\ benefit\ \(part\-time\)|semba\ voucher\ benefits\ \(part\-time\)|an\ excellent\ semba\ voucher\ benefit|the\ excellent\ semba\ voucher\ benefit|semba\-voucher\-benefit\ via\ direct\ deposit|semba\-voucher\-benefits\ via\ direct\ deposit|semba\-voucher\-benefit\ upon\ enrollment|semba\-voucher\-benefits\ upon\ enrollment)[.!)]?$/.test(x));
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
