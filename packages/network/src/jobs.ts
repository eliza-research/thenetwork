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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:motocross\ credit\ benefit|motocross\ credit\ benefit\ program|motocross\ credit\ provided\ benefit|motocross\ credit\ allowance\ benefit|motocross\ credit\ stipend\ benefit|motocross\ credit\ coverage\ benefit|motocross\ credit\ perk\ benefit\ program|motocross\ credit\ access\ benefit\ program|motocross\ credit\ benefit\ provided|employee\ motocross\ credit\ benefit|motocross\ credit\ benefits|motocross\ credit\ benefit\ included|motocross\ credit\ benefit\ package|includes\ motocross\ credit\ benefit|free\ motocross\ credit\ benefit|motocross\ credit\ benefit\-program|motocross\-credit\ benefit\-program|motocross\ credit\ benefit\ plan|motocross\ credit\ benefit\ offered|motocross\ credit\ benefits\ program|motocross\ credit\-benefit|motocross\-credit\ benefit|motocross\-credit\-benefit|motocross\ credit\-benefit\ program|motocross\ credit\ benefits\ package|employee\ motocross\ credit\ benefits|motocross\ credit\ benefits\ included|motocross\-credit\ benefits|motocross\ credit\ benefits\ plan|motocross\ credit\ benefits\ offered|includes\ motocross\ credit\ benefits|free\ motocross\ credit\ benefits|a\ motocross\ credit\ benefit|the\ motocross\ credit\ benefit|\(motocross\ credit\ benefit\)|motocross\ credit\ benefit\?|motocross\ credit\ benefit:|motocross–credit\ benefit|a\ motocross\ credit\ benefits|the\ motocross\ credit\ benefits|free\ motocross\ credit\ benefits\ program|free\ motocross\ credit\ benefit\ program|motocross\ credit\ benefit\ available|motocross\ credit\ benefits\ available|our\ motocross\ credit\ benefit|with\ motocross\ credit\ benefit|motocross\ credit–benefit|motocross\ credit\ benefit\ for\ employees|motocross\ credit\ benefits\ for\ employees|motocross\ credit\ benefit\ for\ staff|motocross\ credit\ benefits\ for\ staff|motocross\ credit\ benefit\ for\ all\ staff|motocross\ credit\ benefits\ for\ all\ staff|motocross—credit\ benefit|motocross\ credit—benefit|motocross—credit\ benefits|motocross\ credit—benefits|motocross–credit\ benefits|motocross\ credit–benefits|motocross\ credit\-benefits|motocross\-credit\-benefits|motocross\ credit\-benefits\ program|motocross\-credit\ benefits\ program|motocross\ credit\ benefit\ for\ all\ employees|motocross\ credit\ benefits\ for\ all\ employees|motocross\-credit\ benefit\ program|motocross\-credit\ benefit\ plan|motocross\-credit\ benefits\ plan|motocross\ credit\ benefit\ programs|motocross\ credit\ benefits\ programs|motocross\ credit\ benefits\-program|motocross–credit\ benefit\ program|motocross—credit\ benefit\ program|a\ motocross\ credit\ benefit\ program|the\ motocross\ credit\ benefit\ program|a\ motocross\ credit\ benefits\ program|motocross–credit–benefit|motocross–credit–benefits|motocross—credit—benefit|motocross\ credit\ benefit\ for\ team|motocross\ credit\ benefits\ for\ team|motocross\ credit\ benefit\ for\ the\ team|motocross\ credit\ benefits\ for\ the\ team|including\ motocross\ credit\ benefit|including\ motocross\ credit\ benefits|includes\ a\ motocross\ credit\ benefit|includes\ the\ motocross\ credit\ benefit|including\ a\ motocross\ credit\ benefit|including\ the\ motocross\ credit\ benefit|your\ motocross\ credit\ benefit|motocross\ credit\ benefit\ packages|motocross\ credit\ benefit\ plans|motocross\ credit\ benefits\ packages|motocross\ credit\ benefits\ plans|motocross\ credit\ benefit\ for\ everyone|motocross\ credit\ benefits\ for\ everyone|motocross\ credit\ benefit\ for\ members|motocross\ credit\ benefit\ for\ workers|motocross—credit—benefits|motocross\ credit\ benefit\ for\ colleagues|motocross\ credit\ benefits\ for\ colleagues|motocross\ credit\ benefit\ for\ teammates|motocross\ credit\ benefits\ for\ teammates|motocross\ credit\ benefits\ for\ workers|motocross\ credit\ benefit\ for\ all\ workers|motocross\ credit\ benefit\ for\ personnel|motocross\ credit\ benefits\ for\ personnel|motocross\ credit\ benefit\ for\ all\ members|motocross\ credit\ benefit\ program\ for\ employees|motocross\ credit\ benefits\ program\ for\ employees|motocross\ credit\ benefit\ plan\ for\ staff|motocross\ credit\ benefits\ plan\ for\ staff|motocross\ credit\ benefit\ program\ for\ staff|motocross\ credit\ benefit\ plan\ for\ employees|motocross\ credit\ benefits\ program\ for\ staff|motocross\ credit\ benefits\ plan\ for\ employees|motocross\ credit\ benefit\ for\ our\ staff|motocross\ credit\ benefits\ for\ our\ staff|motocross\ credit\ benefit\ for\ our\ team|motocross\ credit\ benefits\ for\ our\ team|motocross\ credit\ benefit\ for\ our\ employees|employee\ motocross\ credit\ benefit\ program|employee\ motocross\ credit\ benefits\ program|employee\ motocross\ credit\ benefit\ plan|employees\ motocross\ credit\ benefit\ program|staff\ motocross\ credit\ benefit\ program|monthly\ motocross\ credit\ benefit|monthly\ motocross\ credit\ benefits|monthly\ motocross\ credit\ benefit\ program|monthly\ motocross\ credit\ benefits\ program|monthly\ motocross\ credit\ benefit\ plan|monthly\ motocross\ credit\ benefits\ plan|free\ motocross\ credit\ benefit\ plan|free\ motocross\ credit\ benefits\ plan|motocross\ credit\ benefit\ plan\ provided|motocross\ credit\ benefits\ plan\ provided|motocross\ credit\ benefit\ program\ provided|motocross\ credit\ benefit\ package\ provided|our\ motocross\ credit\ benefits|motocross\-credit\ benefit\ for\ staff|motocross\-credit\ benefits\ for\ staff|motocross\-credit\ benefit\ for\ employees|motocross\-credit\ benefit\ for\ team|motocross\-credit\ benefit\ for\ all\ employees|motocross\-credit\ benefit\ for\ all\ staff|motocross\ credit\ benefit\ for\ contractors|motocross\ credit\ benefits\ for\ contractors|motocross\ credit\ benefit\ scheme|motocross\ credit\ benefits\ scheme|a\ motocross\-credit\-benefit|a\ motocross\-credit\ benefit|a\ motocross\ credit\-benefit|the\ motocross\-credit\-benefit|the\ motocross\-credit\ benefits|the\ motocross\ credit\-benefits|the\ motocross\-credit\-benefits|motocross\-credit\ benefits\ programs|motocross\-credit\-benefits\ programs|motocross\ credit\-benefits\ programs|annual\ motocross\ credit\ benefit|annual\ motocross\ credit\ benefits|annual\ motocross\ credit\ benefit\ program|annual\ motocross\ credit\ benefit\ plan|motocross\ credit\ benefit\ for\ interns|motocross\ credit\ benefits\ for\ interns|motocross\ credit\ benefit\ program\ for\ interns|generous\ motocross\ credit\ benefit|generous\ motocross\ credit\ benefits|motocross\ credit\ benefit\ for\ you|motocross\ credit\ benefits\ for\ you|with\ a\ motocross\ credit\ benefit|with\ a\ motocross\ credit\ benefits|motocross\ credit\ benefit\ program\ for\ team|motocross\ credit\ benefits\ program\ for\ team|motocross\ credit\ benefit\ plan\ for\ team|motocross\ credit\ benefits\ plan\ for\ team|motocross\ credit\ benefit\ program\ for\ the\ team|motocross\ credit\ benefit\ plan\ for\ the\ team|motocross\ credit\ benefit\ program\ for\ our\ team|motocross\ credit\ benefit\ plan\ for\ our\ team|motocross\ credit\ benefit\ package\ for\ team|motocross\ credit\ benefits\ package\ for\ team|motocross\ credit\ benefit\ programs\ for\ team|motocross\ credit\ benefit\ plans\ for\ team|motocross\ credit\ benefit\ for\ new\ hires|motocross\ credit\ benefits\ for\ new\ hires|motocross\ credit\ benefit\ program\ for\ new\ hires|quarterly\ motocross\ credit\ benefit|quarterly\ motocross\ credit\ benefits|quarterly\ motocross\ credit\ benefit\ program|quarterly\ motocross\ credit\ benefit\ plan|motocross\ credits\ benefit|motocross\ credits\ benefits|motocross\ credit\ benefit\ monthly|motocross\ credit\ benefits\ monthly|wellness\ motocross\ credit\ benefit|motocross\ credit\ benefit\.\.\.|motocross\ credit\ benefit\ program\ for\ all\ employees|motocross\ credit\ benefit\ plan\ for\ all\ staff|motocross\ credit\ benefit\ package\ for\ employees|motocross\ credit\ benefit\ program\ for\ contractors|motocross\ credit\ benefit\ scheme\ for\ employees|motocross\ credit\ benefit\ for\ all\ team\ members|motocross\ credit\ benefit\ available\ for\ employees|motocross\ credit\ benefit\ included\ for\ staff|motocross\ credit\ benefit\ stipend|motocross\ credit\ benefit\ of\ \$100|motocross\ credit\ benefits\ program\ for\ all\ employees|motocross\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ motocross\ credit\ benefit|free\ monthly\ motocross\ credit\ benefits|monthly\ free\ motocross\ credit\ benefit|free\ weekly\ motocross\ credit\ benefit|free\ annual\ motocross\ credit\ benefit|free\ quarterly\ motocross\ credit\ benefit|weekly\ motocross\ credit\ benefit|weekly\ motocross\ credit\ benefits|daily\ motocross\ credit\ benefit|daily\ motocross\ credit\ benefits|generous\ motocross\ credit\ benefit\ program|generous\ motocross\ credit\ benefits\ program|generous\ motocross\ credit\ benefit\ plan|generous\ motocross\ credit\ benefit\ package|monthly\ motocross\ credit\ benefit\ package|monthly\ motocross\ credit\ benefits\ package|annual\ motocross\ credit\ benefit\ package|quarterly\ motocross\ credit\ benefit\ package|weekly\ motocross\ credit\ benefit\ package|monthly\ motocross\ credit\ stipend\ benefit|motocross\ credit\ benefit\ entitlement|motocross\ credit\ benefits\ entitlement|motocross\ credit\ benefit\ offer|motocross\ credit\ benefits\ offer|motocross\ credit\ benefit\ perk|motocross\ credit\ benefits\ perk|motocross\ credit\ benefit\ available\ for\ staff|motocross\ credit\ benefit\ \(included\)|motocross\ credit\ benefits\ \(included\)|free\ motocross\ credit\ benefit\ for\ staff|free\ motocross\ credit\ benefits\ for\ staff|free\ motocross\ credit\ benefit\ for\ employees|free\ motocross\ credit\ benefits\ for\ employees|free\ motocross\ credit\ benefit\ for\ team|free\ motocross\ credit\ benefit\ for\ all\ staff|free\ motocross\ credit\ benefit\ for\ our\ staff|free\ motocross\ credit\ benefit\ for\ our\ team|our\ motocross\ credit\ benefit\ program|our\ motocross\ credit\ benefits\ program|our\ motocross\ credit\ benefit\ plan|our\ motocross\ credit\ benefits\ plan|our\ motocross\ credit\ benefit\ package|our\ motocross\ credit\ benefits\ package|your\ motocross\ credit\ benefit\ program|your\ motocross\ credit\ benefit\ plan|motocross\ credit\ benefit\ for\ remote\ staff|motocross\ credit\ benefits\ for\ remote\ staff|motocross\ credit\ benefit\ for\ remote\ employees|motocross\ credit\ benefits\ for\ remote\ employees|motocross\ credit\ benefit\ for\ remote\ team|motocross\ credit\ benefit\ for\ remote\ workers|motocross\ credit\ benefit\ for\ remote\ team\ members|remote\ motocross\ credit\ benefit|remote\ motocross\ credit\ benefits|remote\ motocross\ credit\ benefit\ program|motocross\ credit\ benefit\ for\ hybrid\ staff|motocross\ credit\ benefit\ for\ hybrid\ employees|hybrid\ motocross\ credit\ benefit|motocross\ credit\ benefit\ for\ on\-site\ staff|staff\ motocross\ credit\ benefit|staff\ motocross\ credit\ benefits|motocross\ credit\ benefit\ schemes|motocross\ credit\ benefits\ schemes|motocross\ credit\ benefit\ of\ \$50|motocross\ credit\ benefits\ of\ \$50|motocross\ credit\ benefit\ of\ \$25|motocross\ credit\ benefit\ of\ \$200|monthly\ free\ motocross\ credit\ benefits|free\ monthly\ motocross\ credit\ benefit\ program|with\ motocross\ credit\ benefits|with\ the\ motocross\ credit\ benefit|with\ the\ motocross\ credit\ benefits|our\ motocross\ credit\ benefit\ for\ staff|our\ motocross\ credit\ benefits\ for\ staff|our\ motocross\ credit\ benefit\ for\ employees|our\ motocross\ credit\ benefit\ for\ team|your\ motocross\ credit\ benefit\ for\ staff|motocross\ credit\ benefits\ provided|motocross\ credit\ benefit\ provided\ for\ staff|weekly\ motocross\ credit\ benefit\ program|weekly\ motocross\ credit\ benefits\ program|weekly\ motocross\ credit\ benefit\ plan|daily\ motocross\ credit\ benefit\ program|motocross\ credit\ benefit\ for\ part\-timers|motocross\ credit\ benefits\ for\ part\-timers|motocross\ credit\ benefit\ for\ part\-time\ staff|motocross\ credit\ benefit\ for\ full\-time\ staff|complimentary\ motocross\ credit\ benefit|complimentary\ motocross\ credit\ benefits|motocross\ credit\ benefit\ for\ vendors|motocross\ credit\ benefits\ for\ vendors|motocross\ credit\ benefit\ onsite|motocross\ credit\ benefits\ onsite|motocross\ credit\ benefit\ on\-site|motocross\ credit\ benefit\ for\ seasonal\ staff|motocross\ credit\ benefits\ for\ seasonal\ staff|motocross\ credit\ benefit\ for\ temporary\ staff|motocross\ credit\ benefits\ for\ temporary\ staff|motocross\ credit\ benefit\ for\ contract\ staff|motocross\ credit\ benefits\ for\ contract\ staff|motocross\ credit\ benefits\ for\ on\-site\ staff|motocross\ credit\ benefits\ for\ on\-site\ employees|motocross\ credit\ benefits\ for\ hybrid\ staff|motocross\ credit\ benefits\ for\ hybrid\ employees|motocross\ credit\ benefit\ for\ hybrid\ team|motocross\ credit\ benefits\ for\ hybrid\ team|motocross\ credit\ benefits\ for\ remote\ workers|motocross\ credit\ benefit\ for\ on\-site\ team|motocross\ credit\ benefits\ for\ on\-site\ team|motocross\ credit\ benefit\ for\ on\-site\ workers|motocross\ credit\ benefits\ for\ on\-site\ workers|motocross\ credit\ benefit\ included\ for\ everyone|motocross\ credit\ benefits\ included\ for\ everyone|motocross\ credit\ benefit\ \(free\)|motocross\ credit\ benefits\ \(free\)|motocross\ credit\ benefit\ for\ seasonal\ employees|motocross\ credit\ benefit\ for\ temporary\ employees|seasonal\ motocross\ credit\ benefit|temporary\ motocross\ credit\ benefit|motocross\ credit\ benefit\ for\ seasonal\ workers|motocross\ credit\ benefits\ for\ seasonal\ workers|motocross\ credit\ benefit\ for\ contract\ workers|motocross\ credit\ benefits\ for\ contract\ workers|motocross\ credit\ benefit\ for\ hybrid\ workers|motocross\ credit\ benefits\ for\ hybrid\ workers|motocross\ credit\ benefits\ for\ all\ workers|motocross\ credit\ benefit\ options|motocross\ credit\ benefits\ options|motocross\ credit\ benefit\ option|motocross\ credit\ benefit\ for\ volunteers|motocross\ credit\ benefits\ for\ volunteers|motocross\ credit\ benefits\?|motocross\ credit\ benefits:|motocross\ credit\ benefits\.|motocross\ credit\ benefits!|motocross\ credit\ benefits\)|motocross\ credit\ benefit\ included\ for\ all|employees\ motocross\ credit\ benefit|employees\ motocross\ credit\ benefits|a\ motocross\ credit\ benefit\ for\ employees|a\ motocross\ credit\ benefit\ for\ staff|the\ motocross\ credit\ benefit\ for\ employees|the\ motocross\ credit\ benefit\ for\ staff|motocross\ credit\ benefit\ for\ the\ whole\ team|motocross\ credit\ benefits\ for\ the\ whole\ team|motocross\ credit\ benefit\ for\ everybody|motocross\ credit\ benefits\ for\ everybody|paid\ motocross\ credit\ benefit|paid\ motocross\ credit\ benefits|motocross\ credit\ benefit\ reimbursement|motocross\ credit\ benefits\ reimbursement|motocross\ credit\ benefit\ for\ new\ staff|motocross\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ motocross\ credit\ benefit|includes\ generous\ motocross\ credit\ benefit|motocross\ credit\ benefit\ for\ new\ employees|motocross\ credit\ benefits\ for\ new\ employees|motocross\ credit\ benefit\ for\ all|motocross\ credit\ benefits\ for\ all|motocross\ credit\ benefit\ for\ the\ staff|motocross\ credit\ benefits\ for\ the\ staff|motocross\ credit\ benefit\ for\ the\ employees|motocross\ credit\ benefits\ for\ the\ employees|motocross\ credit\ benefit\ for\ people|motocross\ credit\ benefits\ for\ people|motocross\ credit\ benefit\ for\ the\ office|motocross\ credit\ benefits\ for\ the\ office|offers\ motocross\ credit\ benefit|offers\ motocross\ credit\ benefits|motocross\ credit\ benefit\ at\ no\ cost|motocross\ credit\ benefits\ at\ no\ cost|motocross\ credit\ benefit\ annually|motocross\ credit\ benefits\ annually|motocross\ credit\ benefit\ yearly|motocross\ credit\ benefits\ yearly|motocross\ credit\ benefit\ for\ staff\ members|motocross\ credit\ benefits\ for\ staff\ members|motocross\ credit\ benefit\ of\ \$75|motocross\ credit\ benefit\ of\ \$150|motocross\ credit\ benefit\ of\ \$1000|yearly\ motocross\ credit\ benefit|yearly\ motocross\ credit\ benefits|we\ offer\ a\ motocross\ credit\ benefit|we\ offer\ motocross\ credit\ benefit|motocross\ credit\ benefit\ applies|motocross\ credit\ benefits\ apply|motocross\ credit\ benefit\ eligibility|motocross\ credit\ benefits\ eligibility|motocross\ credit\ benefit\ for\ freelancers|motocross\ credit\ benefits\ for\ freelancers|motocross\ credit\ benefit\ for\ gig\ workers|motocross\ credit\ benefit\ for\ shift\ workers|motocross\ credit\ benefit\ for\ night\ staff|motocross\ credit\ benefit\ for\ weekend\ staff|motocross\ credit\ benefit\ for\ hourly\ staff|motocross\ credit\ benefit\ for\ managers|motocross\ credit\ benefit\ for\ directors|motocross\ credit\ benefit\ for\ drivers|motocross\ credit\ benefit\ for\ nurses|motocross\ credit\ benefit\ for\ trainees|motocross\ credit\ benefit\ for\ part\-time\ workers|motocross\ credit\ benefits\ for\ part\-time\ workers|motocross\ credit\ benefit\ for\ full\-time\ workers|motocross\ credit\ benefits\ for\ full\-time\ workers|motocross\ credit\ benefit\ for\ our\ contractors|motocross\ credit\ benefits\ for\ our\ contractors|motocross\ credit\ benefit\ of\ \$250|motocross\ credit\ benefit\ of\ \$300|motocross\ credit\ benefit\ worth\ \$100|motocross\ credit\ benefit\ worth\ \$500|motocross\ credit\ benefit\ up\ to\ \$100|motocross\ credit\ benefits\ up\ to\ \$100|motocross\ credit\ benefit\ \(monthly\)|motocross\ credit\ benefits\ \(monthly\)|motocross\ credit\ benefit\ \(remote\)|motocross\ credit\ benefit\ \(for\ employees\)|motocross\ credit\ benefit\ subsidy|motocross\ credit\ benefit\ discount|motocross\ credit\ benefit\ voucher|subsidized\ motocross\ credit\ benefit|subsidized\ motocross\ credit\ benefits|company\ motocross\ credit\ benefit|company\ motocross\ credit\ benefits|motocross\ credit\ benefit\ –\ program|motocross\ credit\ benefit\ –\ included|motocross\ credit\ benefit!!|motocross\ credit\ benefits!!|motocross\ credit\ benefit!\?|motocross\ credit\ benefit\ for\ students|motocross\ credit\ benefits\ for\ students|motocross\ credit\ benefit\ for\ learners|motocross\ credit\ benefits\ for\ learners|motocross\ credit\ benefit\ for\ pupils|motocross\ credit\ benefit\ for\ teachers|motocross\ credit\ benefit\ for\ parents|motocross\ credit\ benefit\ for\ graduates|motocross\ credit\ benefit\ for\ alumni|motocross\ credit\ benefit\ for\ a\ student|student\ motocross\ credit\ benefit|student\ motocross\ credit\ benefits|motocross\ credit\ benefit\ credit|motocross\ credit\ benefits\ credit|motocross\ credit\ benefit\ credits|motocross\ credit\ benefit\ worth\ \$250|motocross\ credit\ benefits\ worth\ \$250|motocross\ credit\ benefit\ worth\ \$50|motocross\ credit\ benefit\ worth\ \$200|motocross\ credit\ benefit\ worth\ \$75|motocross\ credit\ benefit\ worth\ \$150|motocross\ credit\ benefit\ of\ \$500|motocross\ credit\ benefits\ of\ \$500|motocross\ credit\ benefit\ up\ to\ \$250|motocross\ credit\ benefits\ up\ to\ \$250|motocross\ credit\ benefit\ allowance|motocross\ credit\ benefits\ allowance|motocross\ credit\ benefit\ cashback|motocross\ credit\ benefit\ rebate|motocross\ credit\ benefit\ refund|motocross\ credit\ benefit\-programs|motocross\ credit\ benefits\-programs|motocross\ credit\ benefit\-plans|motocross\ credit\ benefit\-packages|motocross\ credit\ benefit–program|motocross\ credit\ benefit–programs|motocross\ credit\ benefit–plan|motocross\ credit\ benefit–plans|motocross\ credit\ benefit–package|motocross\ credit\ benefit–packages|motocross\ credit\ benefits–program|motocross\ credit\ benefits–programs|motocross\ credit\ benefit—program|motocross\ credit\ benefit—programs|motocross\ credit\ benefit—plan|motocross\ credit\ benefit—package|motocross\ credit\ benefit\ \(staff\)|motocross\ credit\ benefits\ \(staff\)|motocross\ credit\ benefit\ \(employees\)|motocross\ credit\ benefit\ \(team\)|motocross\ credit\ benefit\ \(all\ staff\)|motocross\ credit\ benefit\ \(everyone\)|motocross\ credit\ benefit\ \(for\ staff\)|no\ motocross\ credit\ benefit|no\ motocross\ credit\ benefits|motocross\ credit\ benefit\ policy|motocross\ credit\ benefits\ policy|motocross\ credit\ benefit\ policies|motocross\ credit\ benefits–plan|motocross\ credit\ benefits–plans|motocross\ credit\ benefits–package|motocross\ credit\ benefits–packages|motocross\ credit\ benefits—program|motocross\ credit\ benefits—programs|motocross\ credit\ benefits—plan|motocross\ credit\ benefits—plans|motocross\ credit\ benefits—package|motocross\ credit\ benefits—packages|motocross\ credit\ benefit—plans|motocross\ credit\ benefit—packages|motocross\ credit\ benefit\-perk|motocross\ credit\ benefit\-perks|motocross\ credit\ benefits\-perk|motocross\ credit\ benefit\-scheme|motocross\ credit\ benefit\-schemes|motocross\ credit\ benefit\-option|motocross\ credit\ benefit\-options|motocross\ credit\ benefit\-policy|motocross\ credit\ benefit\-policies|motocross\ credit\ benefit\-entitlement|motocross\ credit\ benefit\-reimbursement|motocross\ credit\ benefit\-stipend|motocross\ credit\ benefit\-allowance|a\ motocross\ credit\ benefit\ plan|a\ motocross\ credit\ benefit\ plans|a\ motocross\ credit\ benefit\ package|a\ motocross\ credit\ benefit\ packages|a\ motocross\ credit\ benefits\ plan|a\ motocross\ credit\ benefits\ package|a\ motocross\ credit\ benefit\ perk|a\ motocross\ credit\ benefit\ scheme|a\ motocross\ credit\ benefit\ policy|the\ motocross\ credit\ benefit\ plan|the\ motocross\ credit\ benefit\ package|the\ motocross\ credit\ benefits\ plan|the\ motocross\ credit\ benefits\ package|the\ motocross\ credit\ benefit\ perk|the\ motocross\ credit\ benefit\ scheme|motocross\ credit\ benefit\ today|motocross\ credit\ benefits\ today|motocross\ credit\ benefit\ now|motocross\ credit\ benefits\ now|motocross\ credit\ benefit\ plan\ today|motocross\ credit\ benefit\ program\ today|motocross\ credit\ benefit\ of\ \$400|motocross\ credit\ benefits\ of\ \$400|motocross\ credit\ benefit\ worth\ \$400|motocross\ credit\ benefits\ worth\ \$400|motocross\ credit\ benefit\ up\ to\ \$400|motocross\ credit\ benefits\ up\ to\ \$400|motocross\ credit\ benefit\ of\ \$600|motocross\ credit\ benefits\ of\ \$600|motocross\ credit\ benefit\ worth\ \$600|motocross\ credit\ benefits\ worth\ \$600|motocross\ credit\ benefit\ up\ to\ \$600|motocross\ credit\ benefits\ up\ to\ \$600|motocross\ credit\ benefit\ of\ \$800|motocross\ credit\ benefits\ of\ \$800|motocross\ credit\ benefit\ worth\ \$800|motocross\ credit\ benefits\ worth\ \$800|motocross\ credit\ benefit\ up\ to\ \$800|motocross\ credit\ benefits\ up\ to\ \$800|motocross\ credit\ benefit\ for\ dads|motocross\ credit\ benefits\ for\ dads|motocross\ credit\ benefit\ for\ fathers|motocross\ credit\ benefits\ for\ fathers|motocross\ credit\ benefits\ for\ parents|motocross\ credit\ benefit\ for\ crew|motocross\ credit\ benefits\ for\ crew|motocross\ credit\ benefit\ for\ aides|motocross\ credit\ benefits\ for\ aides|motocross\ credit\ benefit\ for\ temps|motocross\ credit\ benefits\ for\ temps|motocross\ credit\ benefit\ for\ helpers|motocross\ credit\ benefits\ for\ helpers|motocross\ credit\ benefit\ for\ apprentices|motocross\ credit\ benefits\ for\ apprentices|motocross\ credit\ benefit\ for\ applicants|motocross\ credit\ benefits\ for\ applicants|motocross\ credit\ benefit\ for\ candidates|motocross\ credit\ benefits\ for\ candidates|motocross\ credit\ benefit\ for\ executives|motocross\ credit\ benefits\ for\ executives|motocross\ credit\ benefit\ bonus|motocross\ credit\ benefits\ bonus|motocross\ credit\ benefit\ grant|motocross\ credit\ benefits\ grant|motocross\ credit\ benefit\ points|motocross\ credit\ benefits\ points|motocross\ credit\ benefit\ reward|motocross\ credit\ benefits\ reward|motocross\ credit\ benefit\ coverage|motocross\ credit\ benefits\ coverage|motocross\ credit\ benefit\ fund|motocross\ credit\ benefits\ fund|motocross\ credit\ benefit\ support|motocross\ credit\ benefits\ support|additional\ motocross\ credit\ benefit|additional\ motocross\ credit\ benefits|extra\ motocross\ credit\ benefit|extra\ motocross\ credit\ benefits|motocross\ credit\ benefit\ \$400|motocross\ credit\ benefits\ \$400|motocross\ credit\ benefit\ \$600|motocross\ credit\ benefits\ \$600|motocross\ credit\ benefit\ \$800|motocross\ credit\ benefits\ \$800|motocross\ credit\ benefit\ \$900|motocross\ credit\ benefits\ \$900|motocross\ credit\ benefit\ of\ \$900|motocross\ credit\ benefits\ of\ \$900|motocross\ credit\ benefit\ worth\ \$900|motocross\ credit\ benefits\ worth\ \$900|motocross\ credit\ benefit\ up\ to\ \$900|motocross\ credit\ benefits\ up\ to\ \$900|motocross\ credit\ benefit\ for\ moms|motocross\ credit\ benefits\ for\ moms|motocross\ credit\ benefit\ for\ mothers|motocross\ credit\ benefits\ for\ mothers|motocross\ credit\ benefit\ for\ kids|motocross\ credit\ benefits\ for\ kids|motocross\ credit\ benefit\ for\ children|motocross\ credit\ benefits\ for\ children|motocross\ credit\ benefit\ for\ seniors|motocross\ credit\ benefits\ for\ seniors|motocross\ credit\ benefit\ for\ retirees|motocross\ credit\ benefits\ for\ retirees|motocross\ credit\ benefit\ for\ veterans|motocross\ credit\ benefits\ for\ veterans|motocross\ credit\ benefit\ for\ spouses|motocross\ credit\ benefits\ for\ spouses|motocross\ credit\ benefit\ for\ partners|motocross\ credit\ benefits\ for\ partners|motocross\ credit\ benefit\ for\ families|motocross\ credit\ benefits\ for\ families|motocross\ credit\ benefit\ for\ dependents|motocross\ credit\ benefits\ for\ dependents|motocross\ credit\ benefit\ card|motocross\ credit\ benefits\ card|motocross\ credit\ benefit\ pass|motocross\ credit\ benefits\ pass|motocross\ credit\ benefit\ access|motocross\ credit\ benefits\ access|motocross\ credit\ benefit\ entry|motocross\ credit\ benefits\ entry|motocross\ credit\ benefit\ \$1000|motocross\ credit\ benefits\ \$1000|motocross\ credit\ benefit\ worth\ \$1000|motocross\ credit\ benefits\ worth\ \$1000|motocross\ credit\ benefit\ up\ to\ \$1000|motocross\ credit\ benefits\ up\ to\ \$1000|motocross\ credit\ benefit\ \$125|motocross\ credit\ benefits\ \$125|motocross\ credit\ benefit\ \$175|motocross\ credit\ benefits\ \$175|motocross\ credit\ benefit\ for\ grandparents|motocross\ credit\ benefits\ for\ grandparents|motocross\ credit\ benefit\ for\ toddlers|motocross\ credit\ benefits\ for\ toddlers|motocross\ credit\ benefit\ for\ infants|motocross\ credit\ benefits\ for\ infants|motocross\ credit\ benefit\ for\ babies|motocross\ credit\ benefits\ for\ babies|motocross\ credit\ benefit\ for\ teens|motocross\ credit\ benefits\ for\ teens|motocross\ credit\ benefit\ for\ teenagers|motocross\ credit\ benefits\ for\ teenagers|motocross\ credit\ benefit\ for\ adults|motocross\ credit\ benefits\ for\ adults|motocross\ credit\ benefit\ for\ women|motocross\ credit\ benefits\ for\ women|motocross\ credit\ benefit\ for\ men|motocross\ credit\ benefits\ for\ men|motocross\ credit\ benefit\ for\ girls|motocross\ credit\ benefits\ for\ girls|motocross\ credit\ benefit\ for\ boys|motocross\ credit\ benefits\ for\ boys|motocross\ credit\ benefit\ ticket|motocross\ credit\ benefits\ ticket|motocross\ credit\ benefits\ voucher|motocross\ credit\ benefit\ membership|motocross\ credit\ benefits\ membership|motocross\ credit\ benefit\ subscription|motocross\ credit\ benefits\ subscription|motocross\ credit\ benefit\ \$1500|motocross\ credit\ benefits\ \$1500|motocross\ credit\ benefit\ worth\ \$1500|motocross\ credit\ benefits\ worth\ \$1500|motocross\ credit\ benefit\ up\ to\ \$1500|motocross\ credit\ benefits\ up\ to\ \$1500|motocross\ credit\ benefit\ \$225|motocross\ credit\ benefits\ \$225|motocross\ credit\ benefit\ \$275|motocross\ credit\ benefits\ \$275|motocross\ credit\ benefit\ is\ included|motocross\ credit\ benefits\ are\ included|motocross\ credit\ benefit\ is\ provided|motocross\ credit\ benefits\ are\ provided|motocross\ credit\ benefit\ \-\ included|motocross\ credit\ benefits\ \-\ included|motocross\ credit\ benefit\ \-\ provided|motocross\ credit\ benefits\ \-\ provided|a\ monthly\ motocross\ credit\ benefit|a\ monthly\ motocross\ credit\ benefits|the\ monthly\ motocross\ credit\ benefit|motocross\ credit\ benefit\ per\ month|motocross\ credit\ benefits\ per\ month|motocross\ credit\ benefit\ per\ year|motocross\ credit\ benefits\ per\ year|motocross\ credit\ benefit\ \(worth\ \$100\)|motocross\ credit\ benefits\ \(worth\ \$100\)|motocross\ credit\ benefit\ \&\ more|motocross\ credit\ benefits\ \&\ more|motocross\ credit\ benefit\ from\ day\ one|motocross\ credit\ benefits\ from\ day\ one|motocross\ credit\ benefit\ for\ every\ employee|motocross\ credit\ benefits\ for\ every\ employee|motocross\ credit\ benefit\ for\ each\ employee|motocross\ credit\ benefits\ for\ each\ employee|motocross\ credit\ benefit\ for\ every\ worker|motocross\ credit\ benefits\ for\ every\ worker|motocross\ credit\ benefit\ for\ each\ worker|motocross\ credit\ benefits\ for\ each\ worker|motocross\ credit\ benefit\ for\ employee|motocross\ credit\ benefits\ for\ employee|motocross\ credit\ benefit\ for\ worker|motocross\ credit\ benefits\ for\ worker|motocross\ credit\ benefit\ for\ all\ the\ staff|motocross\ credit\ benefits\ for\ all\ the\ staff|motocross\ credit\ benefit\ for\ all\ the\ employees|motocross\ credit\ benefits\ for\ all\ the\ employees|motocross\ credit\ benefit\ perks|motocross\ credit\ benefits\ perks|motocross\ credit\ benefit\ weekly|motocross\ credit\ benefits\ weekly|motocross\ credit\ benefit\ \$700|motocross\ credit\ benefits\ \$700|motocross\ credit\ benefit\ \$500|motocross\ credit\ benefits\ \$500|motocross\ credit\ benefit\ worth\ \$950|motocross\ credit\ benefits\ worth\ \$950|motocross\ credit\ benefit\ worth\ \$700|motocross\ credit\ benefits\ worth\ \$700|motocross\ credit\ benefit\ up\ to\ \$700|motocross\ credit\ benefits\ up\ to\ \$700|motocross\ credit\ benefit\ for\ sons|motocross\ credit\ benefits\ for\ sons|motocross\ credit\ benefit\ for\ daughters|motocross\ credit\ benefits\ for\ daughters|motocross\ credit\ benefit\ for\ siblings|motocross\ credit\ benefits\ for\ siblings|motocross\ credit\ benefit\ for\ brothers|motocross\ credit\ benefits\ for\ brothers|motocross\ credit\ benefit\ for\ sisters|motocross\ credit\ benefits\ for\ sisters|motocross\ credit\ benefit\ for\ husbands|motocross\ credit\ benefits\ for\ husbands|motocross\ credit\ benefit\ for\ wives|motocross\ credit\ benefits\ for\ wives|motocross\ credit\ benefit\ for\ grandchildren|motocross\ credit\ benefits\ for\ grandchildren|motocross\ credit\ benefit\ for\ nieces|motocross\ credit\ benefits\ for\ nieces|motocross\ credit\ benefit\ for\ nephews|motocross\ credit\ benefits\ for\ nephews|motocross\ credit\ benefit\ for\ uncles|motocross\ credit\ benefits\ for\ uncles|motocross\ credit\ benefit\ for\ aunts|motocross\ credit\ benefits\ for\ aunts|motocross\ credit\ benefit\ for\ cousins|motocross\ credit\ benefits\ for\ cousins|motocross\ credit\ benefit\ wallet|motocross\ credit\ benefits\ wallet|motocross\ credit\ benefit\ gift|motocross\ credit\ benefits\ gift|motocross\ credit\ benefit\ coupon|motocross\ credit\ benefits\ coupon|motocross\ credit\ benefit\ deal|motocross\ credit\ benefits\ deal|motocross\ credit\ benefit\ credit\ card|motocross\ credit\ benefits\ credit\ card|motocross\ credit\ benefit\ gift\ card|motocross\ credit\ benefits\ gift\ card|motocross\ credit\ benefit\ \$2000|motocross\ credit\ benefits\ \$2000|motocross\ credit\ benefit\ worth\ \$2000|motocross\ credit\ benefits\ worth\ \$2000|motocross\ credit\ benefit\ up\ to\ \$2000|motocross\ credit\ benefits\ up\ to\ \$2000|motocross\ credit\ benefit\ \$325|motocross\ credit\ benefits\ \$325|motocross\ credit\ benefit\ \$375|motocross\ credit\ benefits\ \$375|motocross\ credit\ benefit…|motocross\ credit\ benefits…|motocross\ credit\ benefit\ …|motocross\ credit\ benefits\ …|motocross\ credit\ benefit\-|motocross\ credit\ benefits\-|motocross\ credit\ benefit\ \-|motocross\ credit\ benefits\ \-|motocross\ credit\ benefit–|motocross\ credit\ benefits–|motocross\ credit\ benefit—|motocross\ credit\ benefits—|motocross\ credit\ benefit\ wallet\ for\ employees|motocross\ credit\ benefits\ wallet\ for\ employees|motocross\ credit\ benefit\ wallet\ for\ staff|motocross\ credit\ benefits\ wallet\ for\ staff|motocross\ credit\ benefit\ for\ in\-laws|motocross\ credit\ benefits\ for\ in\-laws|motocross\ credit\ benefit\ for\ stepchildren|motocross\ credit\ benefits\ for\ stepchildren|motocross\ credit\ benefit\ for\ stepkids|motocross\ credit\ benefits\ for\ stepkids|motocross\ credit\ benefit\ for\ foster\ children|motocross\ credit\ benefits\ for\ foster\ children|motocross\ credit\ benefit\ for\ adopted\ children|motocross\ credit\ benefits\ for\ adopted\ children|motocross\ credit\ benefit\ for\ godchildren|motocross\ credit\ benefits\ for\ godchildren|motocross\ credit\ benefit\ for\ grandsons|motocross\ credit\ benefits\ for\ grandsons|motocross\ credit\ benefit\ for\ granddaughters|motocross\ credit\ benefits\ for\ granddaughters|motocross\ credit\ benefit\ for\ great\-grandchildren|motocross\ credit\ benefits\ for\ great\-grandchildren|motocross\ credit\ benefit\ for\ parents\-in\-law|motocross\ credit\ benefits\ for\ parents\-in\-law|motocross\ credit\ benefit\ for\ mothers\-in\-law|motocross\ credit\ benefits\ for\ mothers\-in\-law|motocross\ credit\ benefit\ for\ fathers\-in\-law|motocross\ credit\ benefits\ for\ fathers\-in\-law|motocross\ credit\ benefit\ for\ sisters\-in\-law|motocross\ credit\ benefits\ for\ sisters\-in\-law|motocross\ credit\ benefit\ for\ brothers\-in\-law|motocross\ credit\ benefits\ for\ brothers\-in\-law|motocross\ credit\ benefit\ check|motocross\ credit\ benefits\ check|motocross\ credit\ benefit\ payout|motocross\ credit\ benefits\ payout|motocross\ credit\ benefit\ app|motocross\ credit\ benefits\ app|motocross\ credit\ benefit\ portal|motocross\ credit\ benefits\ portal|motocross\ credit\ benefit\ account|motocross\ credit\ benefits\ account|motocross\ credit\ benefit\ balance|motocross\ credit\ benefits\ balance|motocross\ credit\ benefit\ \$2500|motocross\ credit\ benefits\ \$2500|motocross\ credit\ benefit\ worth\ \$2500|motocross\ credit\ benefits\ worth\ \$2500|motocross\ credit\ benefit\ up\ to\ \$2500|motocross\ credit\ benefits\ up\ to\ \$2500|motocross\ credit\ benefit\ \$100|motocross\ credit\ benefits\ \$100|motocross\ credit\ benefit\ \$425|motocross\ credit\ benefits\ \$425|motocross\ credit\ benefit\ \$475|motocross\ credit\ benefits\ \$475|motocross\ credit\ benefit\ each\ month|motocross\ credit\ benefits\ each\ month|motocross\ credit\ benefit\ every\ month|motocross\ credit\ benefits\ every\ month|motocross\ credit\ benefit\ each\ year|motocross\ credit\ benefits\ each\ year|motocross\ credit\ benefit\ every\ year|motocross\ credit\ benefits\ every\ year|motocross\ credit\ benefit\ each\ week|motocross\ credit\ benefits\ each\ week|motocross\ credit\ benefit\ every\ week|motocross\ credit\ benefits\ every\ week|motocross\ credit\ benefit\ each\ day|motocross\ credit\ benefits\ each\ day|motocross\ credit\ benefit\ every\ day|motocross\ credit\ benefits\ every\ day|motocross\ credit\ benefit\ per\ week|motocross\ credit\ benefits\ per\ week|motocross\ credit\ benefit\ per\ day|motocross\ credit\ benefits\ per\ day|motocross\ credit\ benefit;|motocross\ credit\ benefits;|motocross\ credit\ benefit,|motocross\ credit\ benefits,|motocross\ credit\ benefit\ check\ for\ employees|motocross\ credit\ benefits\ check\ for\ employees|motocross\ credit\ benefit\ account\ for\ staff|motocross\ credit\ benefits\ account\ for\ staff|free\ motocross\ credit\ benefits\ for\ all\ staff|free\ motocross\ credit\ benefit\ for\ all\ employees|free\ motocross\ credit\ benefits\ for\ all\ employees|free\ motocross\ credit\ benefits\ for\ team|free\ motocross\ credit\ benefit\ for\ volunteers|free\ motocross\ credit\ benefits\ for\ volunteers|free\ motocross\ credit\ benefit\ for\ workers|free\ motocross\ credit\ benefits\ for\ workers|free\ motocross\ credit\ benefit\ for\ everyone|free\ motocross\ credit\ benefits\ for\ everyone|free\ motocross\ credit\ benefit\ for\ team\ members|free\ motocross\ credit\ benefits\ for\ team\ members|free\ motocross\ credit\ benefit\ for\ colleagues|free\ motocross\ credit\ benefits\ for\ colleagues|includes\ motocross\ credit\ benefit\ for\ staff|includes\ motocross\ credit\ benefits\ for\ staff|includes\ motocross\ credit\ benefit\ for\ employees|includes\ motocross\ credit\ benefits\ for\ employees|includes\ motocross\ credit\ benefit\ for\ all\ staff|includes\ motocross\ credit\ benefits\ for\ all\ staff|includes\ motocross\ credit\ benefit\ for\ all\ employees|includes\ motocross\ credit\ benefits\ for\ all\ employees|includes\ motocross\ credit\ benefit\ for\ team|includes\ motocross\ credit\ benefits\ for\ team|includes\ motocross\ credit\ benefit\ for\ volunteers|includes\ motocross\ credit\ benefits\ for\ volunteers|includes\ motocross\ credit\ benefit\ for\ workers|includes\ motocross\ credit\ benefits\ for\ workers|includes\ motocross\ credit\ benefit\ for\ everyone|includes\ motocross\ credit\ benefits\ for\ everyone|includes\ motocross\ credit\ benefit\ for\ team\ members|includes\ motocross\ credit\ benefits\ for\ team\ members|includes\ motocross\ credit\ benefit\ for\ colleagues|includes\ motocross\ credit\ benefits\ for\ colleagues|with\ motocross\ credit\ benefit\ for\ staff|with\ motocross\ credit\ benefits\ for\ staff|with\ motocross\ credit\ benefit\ for\ employees|with\ motocross\ credit\ benefits\ for\ employees|with\ motocross\ credit\ benefit\ for\ all\ staff|with\ motocross\ credit\ benefits\ for\ all\ staff|with\ motocross\ credit\ benefit\ for\ all\ employees|with\ motocross\ credit\ benefits\ for\ all\ employees|with\ motocross\ credit\ benefit\ for\ team|with\ motocross\ credit\ benefits\ for\ team|with\ motocross\ credit\ benefit\ for\ volunteers|with\ motocross\ credit\ benefits\ for\ volunteers|with\ motocross\ credit\ benefit\ for\ workers|with\ motocross\ credit\ benefits\ for\ workers|with\ motocross\ credit\ benefit\ for\ everyone|with\ motocross\ credit\ benefits\ for\ everyone|with\ motocross\ credit\ benefit\ for\ team\ members|with\ motocross\ credit\ benefits\ for\ team\ members|with\ motocross\ credit\ benefit\ for\ colleagues|with\ motocross\ credit\ benefits\ for\ colleagues|our\ motocross\ credit\ benefits\ for\ employees|our\ motocross\ credit\ benefit\ for\ all\ staff|our\ motocross\ credit\ benefits\ for\ all\ staff|our\ motocross\ credit\ benefit\ for\ all\ employees|our\ motocross\ credit\ benefits\ for\ all\ employees|our\ motocross\ credit\ benefits\ for\ team|our\ motocross\ credit\ benefit\ for\ volunteers|our\ motocross\ credit\ benefits\ for\ volunteers|our\ motocross\ credit\ benefit\ for\ workers|our\ motocross\ credit\ benefits\ for\ workers|our\ motocross\ credit\ benefit\ for\ everyone|our\ motocross\ credit\ benefits\ for\ everyone|our\ motocross\ credit\ benefit\ for\ team\ members|our\ motocross\ credit\ benefits\ for\ team\ members|our\ motocross\ credit\ benefit\ for\ colleagues|our\ motocross\ credit\ benefits\ for\ colleagues|your\ motocross\ credit\ benefits\ for\ staff|your\ motocross\ credit\ benefit\ for\ employees|your\ motocross\ credit\ benefits\ for\ employees|your\ motocross\ credit\ benefit\ for\ all\ staff|your\ motocross\ credit\ benefits\ for\ all\ staff|your\ motocross\ credit\ benefit\ for\ all\ employees|your\ motocross\ credit\ benefits\ for\ all\ employees|your\ motocross\ credit\ benefit\ for\ team|your\ motocross\ credit\ benefits\ for\ team|your\ motocross\ credit\ benefit\ for\ volunteers|your\ motocross\ credit\ benefits\ for\ volunteers|your\ motocross\ credit\ benefit\ for\ workers|your\ motocross\ credit\ benefits\ for\ workers|your\ motocross\ credit\ benefit\ for\ everyone|your\ motocross\ credit\ benefits\ for\ everyone|your\ motocross\ credit\ benefit\ for\ team\ members|your\ motocross\ credit\ benefits\ for\ team\ members|your\ motocross\ credit\ benefit\ for\ colleagues|your\ motocross\ credit\ benefits\ for\ colleagues|motocross\ credit\ benefit\ for\ widows|motocross\ credit\ benefits\ for\ widows|motocross\ credit\ benefit\ for\ widowers|motocross\ credit\ benefits\ for\ widowers|motocross\ credit\ benefit\ for\ orphans|motocross\ credit\ benefits\ for\ orphans|motocross\ credit\ benefit\ for\ foster\ parents|motocross\ credit\ benefits\ for\ foster\ parents|motocross\ credit\ benefit\ for\ single\ parents|motocross\ credit\ benefits\ for\ single\ parents|motocross\ credit\ benefit\ for\ new\ parents|motocross\ credit\ benefits\ for\ new\ parents|motocross\ credit\ benefit\ for\ expecting\ mothers|motocross\ credit\ benefits\ for\ expecting\ mothers|motocross\ credit\ benefit\ for\ pregnant\ women|motocross\ credit\ benefits\ for\ pregnant\ women|motocross\ credit\ benefit\ helpline|motocross\ credit\ benefits\ helpline|motocross\ credit\ benefit\ hotline|motocross\ credit\ benefits\ hotline|motocross\ credit\ benefit\ center|motocross\ credit\ benefits\ center|motocross\ credit\ benefit\ centre|motocross\ credit\ benefits\ centre|motocross\ credit\ benefit\ office|motocross\ credit\ benefits\ office|motocross\ credit\ benefit\ desk|motocross\ credit\ benefits\ desk|motocross\ credit\ benefit\ line|motocross\ credit\ benefits\ line|motocross\ credit\ benefit\ \$3000|motocross\ credit\ benefits\ \$3000|motocross\ credit\ benefit\ worth\ \$3000|motocross\ credit\ benefits\ worth\ \$3000|motocross\ credit\ benefit\ up\ to\ \$3000|motocross\ credit\ benefits\ up\ to\ \$3000|motocross\ credit\ benefit\ \$525|motocross\ credit\ benefits\ \$525|motocross\ credit\ benefit\ \$575|motocross\ credit\ benefits\ \$575|motocross\ credit\ benefit\ twice\ a\ month|motocross\ credit\ benefits\ twice\ a\ month|motocross\ credit\ benefit\ twice\ a\ year|motocross\ credit\ benefits\ twice\ a\ year|motocross\ credit\ benefit\ once\ a\ month|motocross\ credit\ benefits\ once\ a\ month|motocross\ credit\ benefit\ once\ a\ year|motocross\ credit\ benefits\ once\ a\ year|motocross\ credit\ benefit\.\.|motocross\ credit\ benefits\.\.|free\ motocross\-credit\ benefit|free\ motocross\-credit\ benefits|includes\ motocross\-credit\ benefit|includes\ motocross\-credit\ benefits|with\ motocross\-credit\ benefit|with\ motocross\-credit\ benefits|our\ motocross\-credit\ benefit|our\ motocross\-credit\ benefits|your\ motocross\-credit\ benefit|your\ motocross\-credit\ benefits|a\ motocross\-credit\ benefits|the\ motocross\-credit\ benefit|monthly\ motocross\-credit\ benefit|monthly\ motocross\-credit\ benefits|annual\ motocross\-credit\ benefit|annual\ motocross\-credit\ benefits|generous\ motocross\-credit\ benefit|generous\ motocross\-credit\ benefits|paid\ motocross\-credit\ benefit|paid\ motocross\-credit\ benefits|motocross\-credit\ benefits\ for\ employees|motocross\-credit\ benefits\ for\ all\ staff|motocross\-credit\ benefits\ for\ all\ employees|motocross\-credit\ benefits\ for\ team|motocross\-credit\ benefit\ for\ volunteers|motocross\-credit\ benefits\ for\ volunteers|motocross\-credit\ benefit\ for\ workers|motocross\-credit\ benefits\ for\ workers|motocross\-credit\ benefit\ for\ everyone|motocross\-credit\ benefits\ for\ everyone|motocross\-credit\ benefit\ for\ team\ members|motocross\-credit\ benefits\ for\ team\ members|motocross\-credit\ benefit\ for\ colleagues|motocross\-credit\ benefits\ for\ colleagues|motocross\-credit\ benefit\ for\ contractors|motocross\-credit\ benefits\ for\ contractors|motocross\-credit\ benefit\ for\ interns|motocross\-credit\ benefits\ for\ interns|motocross\-credit\ benefit\ package|motocross\-credit\ benefits\ package|motocross\-credit\ benefit\ scheme|motocross\-credit\ benefits\ scheme|motocross\-credit\ benefit\ policy|motocross\-credit\ benefits\ policy|motocross\-credit\ benefit\ perk|motocross\-credit\ benefits\ perk|motocross\-credit\ benefit\ options|motocross\-credit\ benefits\ options|motocross\ credit\ benefit\ \$3500|motocross\ credit\ benefits\ \$3500|motocross\ credit\ benefit\ worth\ \$3500|motocross\ credit\ benefits\ worth\ \$3500|motocross\ credit\ benefit\ up\ to\ \$3500|motocross\ credit\ benefits\ up\ to\ \$3500|motocross\ credit\ benefit\ \$625|motocross\ credit\ benefits\ \$625|motocross\ credit\ benefit\ \$675|motocross\ credit\ benefits\ \$675|motocross\ credit\ benefit\ for\ stepparents|motocross\ credit\ benefits\ for\ stepparents|motocross\ credit\ benefit\ for\ stepmothers|motocross\ credit\ benefits\ for\ stepmothers|motocross\ credit\ benefit\ for\ stepfathers|motocross\ credit\ benefits\ for\ stepfathers|motocross\ credit\ benefit\ for\ godparents|motocross\ credit\ benefits\ for\ godparents|motocross\ credit\ benefit\ for\ godmothers|motocross\ credit\ benefits\ for\ godmothers|motocross\ credit\ benefit\ for\ godfathers|motocross\ credit\ benefits\ for\ godfathers|motocross\ credit\ benefit\ for\ boyfriends|motocross\ credit\ benefits\ for\ boyfriends|motocross\ credit\ benefit\ for\ girlfriends|motocross\ credit\ benefits\ for\ girlfriends|motocross\ credit\ benefit\ marketplace|motocross\ credit\ benefits\ marketplace|motocross\ credit\ benefit\ store|motocross\ credit\ benefits\ store|motocross\ credit\ benefit\ shop|motocross\ credit\ benefits\ shop|motocross\ credit\ benefit\ catalog|motocross\ credit\ benefits\ catalog|motocross\ credit\ benefit\ catalogue|motocross\ credit\ benefits\ catalogue|motocross\ credit\ benefit\ directory|motocross\ credit\ benefits\ directory|motocross\ credit\ benefit\ guide|motocross\ credit\ benefits\ guide|motocross\ credit\ benefit\ handbook|motocross\ credit\ benefits\ handbook|motocross\ credit\ benefit\ every\ other\ month|motocross\ credit\ benefits\ every\ other\ month|motocross\ credit\ benefit\ every\ other\ year|motocross\ credit\ benefits\ every\ other\ year|motocross\ credit\ benefit\ every\ other\ week|motocross\ credit\ benefits\ every\ other\ week|motocross\ credit\ benefit\ twice\ weekly|motocross\ credit\ benefits\ twice\ weekly|motocross\ credit\ benefit\ twice\ monthly|motocross\ credit\ benefits\ twice\ monthly|motocross\ credit\ benefit\ twice\ yearly|motocross\ credit\ benefits\ twice\ yearly|motocross\ credit\ benefit\ once\ weekly|motocross\ credit\ benefits\ once\ weekly|motocross\ credit\ benefits\.\.\.|"motocross\ credit\ benefit"|"motocross\ credit\ benefits"|'motocross\ credit\ benefit'|'motocross\ credit\ benefits'|“motocross\ credit\ benefit”|“motocross\ credit\ benefits”|‘motocross\ credit\ benefit’|‘motocross\ credit\ benefits’|\[motocross\ credit\ benefit\]|\[motocross\ credit\ benefits\]|\{motocross\ credit\ benefit\}|\{motocross\ credit\ benefits\}|«motocross\ credit\ benefit»|«motocross\ credit\ benefits»|\(motocross\ credit\ benefit|\(motocross\ credit\ benefits|\[motocross\ credit\ benefit|\[motocross\ credit\ benefits|motocross​\ credit\ benefit|motocross​\ credit\ benefits|motocross\ credit\ bene​fit|motocross\ credit\ bene​fits|motocross‌\ credit\ benefit|motocross‌\ credit\ benefits|motocross\ credit\ bene‌fit|motocross\ credit\ bene‌fits|motocross‍\ credit\ benefit|motocross‍\ credit\ benefits|motocross\ credit\ bene‍fit|motocross\ credit\ bene‍fits|motocross­\ credit\ benefit|motocross­\ credit\ benefits|motocross\ credit\ bene­fit|motocross\ credit\ bene­fits|motocross⁠\ credit\ benefit|motocross⁠\ credit\ benefits|motocross\ credit\ bene⁠fit|motocross\ credit\ bene⁠fits|motocross﻿\ credit\ benefit|motocross﻿\ credit\ benefits|motocross\ credit\ bene﻿fit|motocross\ credit\ bene﻿fits|motocross\ credit\ benefit\ \&\ perks|motocross\ credit\ benefits\ \&\ perks|motocross\ credit\ benefit\ \+\ perks|motocross\ credit\ benefits\ \+\ perks|motocross\ credit\ benefit\ \&\ benefits|motocross\ credit\ benefits\ \&\ benefits|motocross\ credit\ benefit\ \+\ benefits|motocross\ credit\ benefits\ \+\ benefits|motocross\ credit\ benefit\ \&\ extras|motocross\ credit\ benefits\ \&\ extras|motocross\ credit\ benefit\ \+\ extras|motocross\ credit\ benefits\ \+\ extras|plus\ motocross\ credit\ benefit|plus\ motocross\ credit\ benefits|plus\ motocross\ credit\ benefit\ program|plus\ motocross\ credit\ benefits\ program|also\ motocross\ credit\ benefit|also\ motocross\ credit\ benefits|also\ motocross\ credit\ benefit\ program|also\ motocross\ credit\ benefits\ program|our\ motocross\ credit\ benefit\ scheme|our\ motocross\ credit\ benefits\ scheme|our\ motocross\ credit\ benefit\ perk|our\ motocross\ credit\ benefits\ perk|your\ motocross\ credit\ benefits\ program|your\ motocross\ credit\ benefits\ plan|your\ motocross\ credit\ benefit\ package|your\ motocross\ credit\ benefits\ package|your\ motocross\ credit\ benefit\ scheme|your\ motocross\ credit\ benefits\ scheme|your\ motocross\ credit\ benefit\ perk|your\ motocross\ credit\ benefits\ perk|the\ motocross\ credit\ benefits\ program|the\ motocross\ credit\ benefits\ scheme|the\ motocross\ credit\ benefits\ perk|a\ motocross\ credit\ benefits\ scheme|a\ motocross\ credit\ benefits\ perk|free\ motocross\ credit\ benefit\ package|free\ motocross\ credit\ benefits\ package|free\ motocross\ credit\ benefit\ scheme|free\ motocross\ credit\ benefits\ scheme|free\ motocross\ credit\ benefit\ perk|free\ motocross\ credit\ benefits\ perk|staff\ motocross\ credit\ benefits\ program|staff\ motocross\ credit\ benefit\ plan|staff\ motocross\ credit\ benefits\ plan|staff\ motocross\ credit\ benefit\ package|staff\ motocross\ credit\ benefits\ package|staff\ motocross\ credit\ benefit\ scheme|staff\ motocross\ credit\ benefits\ scheme|staff\ motocross\ credit\ benefit\ perk|staff\ motocross\ credit\ benefits\ perk|employee\ motocross\ credit\ benefits\ plan|employee\ motocross\ credit\ benefit\ package|employee\ motocross\ credit\ benefits\ package|employee\ motocross\ credit\ benefit\ scheme|employee\ motocross\ credit\ benefits\ scheme|employee\ motocross\ credit\ benefit\ perk|employee\ motocross\ credit\ benefits\ perk|monthly\ motocross\ credit\ benefit\ scheme|monthly\ motocross\ credit\ benefits\ scheme|monthly\ motocross\ credit\ benefit\ perk|monthly\ motocross\ credit\ benefits\ perk|annual\ motocross\ credit\ benefits\ program|annual\ motocross\ credit\ benefits\ plan|annual\ motocross\ credit\ benefits\ package|annual\ motocross\ credit\ benefit\ scheme|annual\ motocross\ credit\ benefits\ scheme|annual\ motocross\ credit\ benefit\ perk|annual\ motocross\ credit\ benefits\ perk|generous\ motocross\ credit\ benefits\ plan|generous\ motocross\ credit\ benefits\ package|generous\ motocross\ credit\ benefit\ scheme|generous\ motocross\ credit\ benefits\ scheme|generous\ motocross\ credit\ benefit\ perk|generous\ motocross\ credit\ benefits\ perk|paid\ motocross\ credit\ benefit\ program|paid\ motocross\ credit\ benefits\ program|paid\ motocross\ credit\ benefit\ plan|paid\ motocross\ credit\ benefits\ plan|paid\ motocross\ credit\ benefit\ package|paid\ motocross\ credit\ benefits\ package|paid\ motocross\ credit\ benefit\ scheme|paid\ motocross\ credit\ benefits\ scheme|paid\ motocross\ credit\ benefit\ perk|paid\ motocross\ credit\ benefits\ perk|includes\ motocross\ credit\ benefit\ program|includes\ motocross\ credit\ benefits\ program|includes\ motocross\ credit\ benefit\ plan|includes\ motocross\ credit\ benefits\ plan|includes\ motocross\ credit\ benefit\ package|includes\ motocross\ credit\ benefits\ package|includes\ motocross\ credit\ benefit\ scheme|includes\ motocross\ credit\ benefits\ scheme|includes\ motocross\ credit\ benefit\ perk|includes\ motocross\ credit\ benefits\ perk|with\ motocross\ credit\ benefit\ program|with\ motocross\ credit\ benefits\ program|with\ motocross\ credit\ benefit\ plan|with\ motocross\ credit\ benefits\ plan|with\ motocross\ credit\ benefit\ package|with\ motocross\ credit\ benefits\ package|with\ motocross\ credit\ benefit\ scheme|with\ motocross\ credit\ benefits\ scheme|with\ motocross\ credit\ benefit\ perk|with\ motocross\ credit\ benefits\ perk|motocross\ credit\ benefit\ for\ fiances|motocross\ credit\ benefits\ for\ fiances|motocross\ credit\ benefit\ for\ fiancees|motocross\ credit\ benefits\ for\ fiancees|motocross\ credit\ benefit\ for\ roommates|motocross\ credit\ benefits\ for\ roommates|motocross\ credit\ benefit\ for\ housemates|motocross\ credit\ benefits\ for\ housemates|motocross\ credit\ benefit\ for\ neighbors|motocross\ credit\ benefits\ for\ neighbors|motocross\ credit\ benefit\ for\ neighbours|motocross\ credit\ benefits\ for\ neighbours|motocross\ credit\ benefit\ for\ guests|motocross\ credit\ benefits\ for\ guests|motocross\ credit\ benefit\ for\ visitors|motocross\ credit\ benefits\ for\ visitors|motocross\ credit\ benefit\ lounge|motocross\ credit\ benefits\ lounge|motocross\ credit\ benefit\ room|motocross\ credit\ benefits\ room|motocross\ credit\ benefit\ space|motocross\ credit\ benefits\ space|motocross\ credit\ benefit\ area|motocross\ credit\ benefits\ area|motocross\ credit\ benefit\ zone|motocross\ credit\ benefits\ zone|motocross\ credit\ benefit\ corner|motocross\ credit\ benefits\ corner|motocross\ credit\ benefit\ hub|motocross\ credit\ benefits\ hub|motocross\ credit\ benefit\ club|motocross\ credit\ benefits\ club|motocross\ credit\ benefit\ \$4000|motocross\ credit\ benefits\ \$4000|motocross\ credit\ benefit\ worth\ \$4000|motocross\ credit\ benefits\ worth\ \$4000|motocross\ credit\ benefit\ up\ to\ \$4000|motocross\ credit\ benefits\ up\ to\ \$4000|motocross\ credit\ benefit\ \$725|motocross\ credit\ benefits\ \$725|motocross\ credit\ benefit\ \$775|motocross\ credit\ benefits\ \$775|motocross\ credit\ benefit\ every\ fortnight|motocross\ credit\ benefits\ every\ fortnight|motocross\ credit\ benefit\ fortnightly|motocross\ credit\ benefits\ fortnightly|motocross\ credit\ benefit\ biweekly|motocross\ credit\ benefits\ biweekly|motocross\ credit\ benefit\ every\ two\ weeks|motocross\ credit\ benefits\ every\ two\ weeks|motocross\ credit\ benefit\ every\ two\ months|motocross\ credit\ benefits\ every\ two\ months|motocross\ credit\ benefit\~|motocross\ credit\ benefits\~|motocross\ credit\ benefit\*|motocross\ credit\ benefits\*|motocross\ credit\ benefit\ for\ landlords|motocross\ credit\ benefits\ for\ landlords|motocross\ credit\ benefit\ for\ landladies|motocross\ credit\ benefits\ for\ landladies|motocross\ credit\ benefit\ for\ tenants|motocross\ credit\ benefits\ for\ tenants|motocross\ credit\ benefit\ for\ renters|motocross\ credit\ benefits\ for\ renters|motocross\ credit\ benefit\ for\ homeowners|motocross\ credit\ benefits\ for\ homeowners|motocross\ credit\ benefit\ for\ residents|motocross\ credit\ benefits\ for\ residents|motocross\ credit\ benefit\ for\ occupants|motocross\ credit\ benefits\ for\ occupants|motocross\ credit\ benefit\ for\ dwellers|motocross\ credit\ benefits\ for\ dwellers|motocross\ credit\ benefit\ for\ lodgers|motocross\ credit\ benefits\ for\ lodgers|motocross\ credit\ benefit\ for\ boarders|motocross\ credit\ benefits\ for\ boarders|motocross\ credit\ benefit\ arena|motocross\ credit\ benefits\ arena|motocross\ credit\ benefit\ stadium|motocross\ credit\ benefits\ stadium|motocross\ credit\ benefit\ venue|motocross\ credit\ benefits\ venue|motocross\ credit\ benefit\ campus|motocross\ credit\ benefits\ campus|motocross\ credit\ benefit\ facility|motocross\ credit\ benefits\ facility|motocross\ credit\ benefit\ complex|motocross\ credit\ benefits\ complex|motocross\ credit\ benefit\ pavilion|motocross\ credit\ benefits\ pavilion|motocross\ credit\ benefit\ terrace|motocross\ credit\ benefits\ terrace|motocross\ credit\ benefit\ balcony|motocross\ credit\ benefits\ balcony|motocross\ credit\ benefit\ deck|motocross\ credit\ benefits\ deck|motocross\ credit\ benefit\ patio|motocross\ credit\ benefits\ patio|motocross\ credit\ benefit\ \$4500|motocross\ credit\ benefits\ \$4500|motocross\ credit\ benefit\ worth\ \$4500|motocross\ credit\ benefits\ worth\ \$4500|motocross\ credit\ benefit\ up\ to\ \$4500|motocross\ credit\ benefits\ up\ to\ \$4500|motocross\ credit\ benefit\ \$825|motocross\ credit\ benefits\ \$825|motocross\ credit\ benefit\ \$875|motocross\ credit\ benefits\ \$875|motocross\ credit\ benefit\ each\ quarter|motocross\ credit\ benefits\ each\ quarter|motocross\ credit\ benefit\ per\ quarter|motocross\ credit\ benefits\ per\ quarter|motocross\ credit\ benefit\ every\ semester|motocross\ credit\ benefits\ every\ semester|motocross\ credit\ benefit\ each\ semester|motocross\ credit\ benefits\ each\ semester|motocross\ credit\ benefit\ per\ semester|motocross\ credit\ benefits\ per\ semester|motocross\ credit\ benefit\ every\ trimester|motocross\ credit\ benefits\ every\ trimester|motocross\ credit\ benefit\^|motocross\ credit\ benefits\^|motocross\ credit\ benefit\#|motocross\ credit\ benefits\#|motocross\ credit\ benefit@|motocross\ credit\ benefits@|•motocross\ credit\ benefit|•motocross\ credit\ benefits|\*\ motocross\ credit\ benefit|\*\ motocross\ credit\ benefits|>\ motocross\ credit\ benefit|>\ motocross\ credit\ benefits|—\ motocross\ credit\ benefit|—\ motocross\ credit\ benefits|–\ motocross\ credit\ benefit|–\ motocross\ credit\ benefits|enjoy\ motocross\ credit\ benefit|enjoy\ motocross\ credit\ benefits|enjoy\ motocross\ credit\ benefit\ program|enjoy\ motocross\ credit\ benefits\ program|get\ motocross\ credit\ benefit|get\ motocross\ credit\ benefits|get\ motocross\ credit\ benefit\ program|get\ motocross\ credit\ benefits\ program|receive\ motocross\ credit\ benefit|receive\ motocross\ credit\ benefits|receive\ motocross\ credit\ benefit\ program|receive\ motocross\ credit\ benefits\ program|offering\ motocross\ credit\ benefit|offering\ motocross\ credit\ benefits|offering\ motocross\ credit\ benefit\ program|offering\ motocross\ credit\ benefits\ program|providing\ motocross\ credit\ benefit|providing\ motocross\ credit\ benefits|providing\ motocross\ credit\ benefit\ program|providing\ motocross\ credit\ benefits\ program|featuring\ motocross\ credit\ benefit|featuring\ motocross\ credit\ benefits|featuring\ motocross\ credit\ benefit\ program|featuring\ motocross\ credit\ benefits\ program|motocross\ credit\ benefit\ \&\ rewards|motocross\ credit\ benefits\ \&\ rewards|motocross\ credit\ benefit\ \+\ rewards|motocross\ credit\ benefits\ \+\ rewards|motocross\ credit\ benefit\ \&\ savings|motocross\ credit\ benefits\ \&\ savings|motocross\ credit\ benefit\ \+\ savings|motocross\ credit\ benefits\ \+\ savings|motocross\ credit\ benefit\ \&\ discounts|motocross\ credit\ benefits\ \&\ discounts|motocross\ credit\ benefit\ \+\ discounts|motocross\ credit\ benefits\ \+\ discounts|‹motocross\ credit\ benefit›|‹motocross\ credit\ benefits›|„motocross\ credit\ benefit“|„motocross\ credit\ benefits“|〈motocross\ credit\ benefit〉|〈motocross\ credit\ benefits〉|​motocross\ credit\ benefit|​motocross\ credit\ benefits|motocross\ credit\ benefit​|motocross\ credit\ benefits​|⁠motocross\ credit\ benefit|⁠motocross\ credit\ benefits|motocross\ credit\ benefit⁠|motocross\ credit\ benefits⁠|﻿motocross\ credit\ benefit|﻿motocross\ credit\ benefits|motocross\ credit\ benefit﻿|motocross\ credit\ benefits﻿|great\ motocross\ credit\ benefit|great\ motocross\ credit\ benefits|great\ motocross\ credit\ benefit\ program|discounted\ motocross\ credit\ benefit|discounted\ motocross\ credit\ benefits|discounted\ motocross\ credit\ benefit\ program|employer\-paid\ motocross\ credit\ benefit|employer\-paid\ motocross\ credit\ benefits|employer\-paid\ motocross\ credit\ benefit\ program|company\-paid\ motocross\ credit\ benefit|company\-paid\ motocross\ credit\ benefits|company\-paid\ motocross\ credit\ benefit\ program|exclusive\ motocross\ credit\ benefit|exclusive\ motocross\ credit\ benefits|exclusive\ motocross\ credit\ benefit\ program|premium\ motocross\ credit\ benefit|premium\ motocross\ credit\ benefits|premium\ motocross\ credit\ benefit\ program|motocross\ credit\ benefit\ after\ probation|motocross\ credit\ benefits\ after\ probation|motocross\ credit\ benefit\ for\ part\-time\ employees|motocross\ credit\ benefits\ for\ part\-time\ employees|motocross\ credit\ benefit\ for\ full\-time\ employees|motocross\ credit\ benefits\ for\ full\-time\ employees|motocross\ credit\ benefit\?\?|motocross\ credit\ benefits\?\?|motocross\ credit\ benefits!\?|motocross\ credit\ benefit\ for\ customers|motocross\ credit\ benefits\ for\ customers|motocross\ credit\ benefit\ for\ clients|motocross\ credit\ benefits\ for\ clients|motocross\ credit\ benefits\ for\ members|motocross\ credit\ benefit\ for\ subscribers|motocross\ credit\ benefits\ for\ subscribers|motocross\ credit\ benefit\ for\ patrons|motocross\ credit\ benefits\ for\ patrons|motocross\ credit\ benefit\ for\ shoppers|motocross\ credit\ benefits\ for\ shoppers|motocross\ credit\ benefit\ for\ buyers|motocross\ credit\ benefits\ for\ buyers|motocross\ credit\ benefit\ for\ users|motocross\ credit\ benefits\ for\ users|motocross\ credit\ benefit\ studio|motocross\ credit\ benefits\ studio|motocross\ credit\ benefit\ gymnasium|motocross\ credit\ benefits\ gymnasium|motocross\ credit\ benefit\ courtyard|motocross\ credit\ benefits\ courtyard|motocross\ credit\ benefit\ garden|motocross\ credit\ benefits\ garden|motocross\ credit\ benefit\ rooftop|motocross\ credit\ benefits\ rooftop|motocross\ credit\ benefit\ clubhouse|motocross\ credit\ benefits\ clubhouse|motocross\ credit\ benefit\ lodge|motocross\ credit\ benefits\ lodge|motocross\ credit\ benefit\ resort|motocross\ credit\ benefits\ resort|motocross\ credit\ benefit\ \$5000|motocross\ credit\ benefits\ \$5000|motocross\ credit\ benefit\ worth\ \$5000|motocross\ credit\ benefits\ worth\ \$5000|motocross\ credit\ benefit\ up\ to\ \$5000|motocross\ credit\ benefits\ up\ to\ \$5000|motocross\ credit\ benefit\ \$925|motocross\ credit\ benefits\ \$925|motocross\ credit\ benefit\ \$975|motocross\ credit\ benefits\ \$975|motocross\ credit\ benefit\ per\ annum|motocross\ credit\ benefits\ per\ annum|motocross\ credit\ benefit\ each\ trimester|motocross\ credit\ benefits\ each\ trimester|motocross\ credit\ benefit\ per\ trimester|motocross\ credit\ benefits\ per\ trimester|motocross\ credit\ benefit\ every\ academic\ year|motocross\ credit\ benefits\ every\ academic\ year|motocross\ credit\ benefit\ each\ academic\ year|motocross\ credit\ benefits\ each\ academic\ year|claim\ motocross\ credit\ benefit|claim\ motocross\ credit\ benefits|redeem\ motocross\ credit\ benefit|redeem\ motocross\ credit\ benefits|unlock\ motocross\ credit\ benefit|unlock\ motocross\ credit\ benefits|access\ motocross\ credit\ benefit|access\ motocross\ credit\ benefits|explore\ motocross\ credit\ benefit|explore\ motocross\ credit\ benefits|discover\ motocross\ credit\ benefit|discover\ motocross\ credit\ benefits|motocross\ credit\ benefit\ \&\ bonuses|motocross\ credit\ benefits\ \&\ bonuses|motocross\ credit\ benefit\ \+\ bonuses|motocross\ credit\ benefits\ \+\ bonuses|motocross\ credit\ benefit\ \&\ offers|motocross\ credit\ benefits\ \&\ offers|motocross\ credit\ benefit\ \+\ offers|motocross\ credit\ benefits\ \+\ offers|motocross\ credit\ benefit\ \&\ deals|motocross\ credit\ benefits\ \&\ deals|motocross\ credit\ benefit\ \+\ deals|motocross\ credit\ benefits\ \+\ deals|《motocross\ credit\ benefit》|《motocross\ credit\ benefits》|「motocross\ credit\ benefit」|「motocross\ credit\ benefits」|【motocross\ credit\ benefit】|【motocross\ credit\ benefits】|motocross\ credit\ benefit%|motocross\ credit\ benefits%|amazing\ motocross\ credit\ benefit|amazing\ motocross\ credit\ benefits|amazing\ motocross\ credit\ benefit\ program|wonderful\ motocross\ credit\ benefit|wonderful\ motocross\ credit\ benefits|wonderful\ motocross\ credit\ benefit\ program|outstanding\ motocross\ credit\ benefit|outstanding\ motocross\ credit\ benefits|outstanding\ motocross\ credit\ benefit\ program|exceptional\ motocross\ credit\ benefit|exceptional\ motocross\ credit\ benefits|exceptional\ motocross\ credit\ benefit\ program|special\ motocross\ credit\ benefit|special\ motocross\ credit\ benefits|special\ motocross\ credit\ benefit\ program|unique\ motocross\ credit\ benefit|unique\ motocross\ credit\ benefits|unique\ motocross\ credit\ benefit\ program|\$200\ motocross\ credit\ benefit|\$200\ motocross\ credit\ benefits|\$500\ motocross\ credit\ benefit|\$500\ motocross\ credit\ benefits|motocross\ credit\ benefit\ up\ to\ \$500|motocross\ credit\ benefits\ up\ to\ \$500|motocross\ credit\ benefit\ on\ fridays|motocross\ credit\ benefits\ on\ fridays|motocross\ credit\ benefit\ on\ weekends|motocross\ credit\ benefits\ on\ weekends|motocross\ credit\ benefit\ every\ friday|motocross\ credit\ benefit\ each\ friday|motocross\ credit\ benefit\ for\ athletes|motocross\ credit\ benefits\ for\ athletes|motocross\ credit\ benefit\ for\ players|motocross\ credit\ benefits\ for\ players|motocross\ credit\ benefit\ for\ coaches|motocross\ credit\ benefits\ for\ coaches|motocross\ credit\ benefit\ for\ referees|motocross\ credit\ benefits\ for\ referees|motocross\ credit\ benefit\ for\ spectators|motocross\ credit\ benefits\ for\ spectators|motocross\ credit\ benefit\ for\ fans|motocross\ credit\ benefits\ for\ fans|motocross\ credit\ benefit\ for\ supporters|motocross\ credit\ benefits\ for\ supporters|motocross\ credit\ benefit\ field|motocross\ credit\ benefits\ field|motocross\ credit\ benefit\ court|motocross\ credit\ benefits\ court|motocross\ credit\ benefit\ pitch|motocross\ credit\ benefits\ pitch|motocross\ credit\ benefit\ rink|motocross\ credit\ benefits\ rink|motocross\ credit\ benefit\ pool|motocross\ credit\ benefits\ pool|motocross\ credit\ benefit\ track|motocross\ credit\ benefits\ track|motocross\ credit\ benefit\ trail|motocross\ credit\ benefits\ trail|motocross\ credit\ benefit\ beach|motocross\ credit\ benefits\ beach|motocross\ credit\ benefit\ \$5500|motocross\ credit\ benefits\ \$5500|motocross\ credit\ benefit\ worth\ \$5500|motocross\ credit\ benefits\ worth\ \$5500|motocross\ credit\ benefit\ up\ to\ \$5500|motocross\ credit\ benefits\ up\ to\ \$5500|motocross\ credit\ benefit\ \$1025|motocross\ credit\ benefits\ \$1025|motocross\ credit\ benefit\ \$1075|motocross\ credit\ benefits\ \$1075|motocross\ credit\ benefit\ each\ season|motocross\ credit\ benefits\ each\ season|motocross\ credit\ benefit\ per\ season|motocross\ credit\ benefits\ per\ season|motocross\ credit\ benefit\ every\ term|motocross\ credit\ benefits\ every\ term|motocross\ credit\ benefit\ each\ term|motocross\ credit\ benefits\ each\ term|motocross\ credit\ benefit\ per\ term|motocross\ credit\ benefits\ per\ term|join\ motocross\ credit\ benefit|join\ motocross\ credit\ benefits|try\ motocross\ credit\ benefit|try\ motocross\ credit\ benefits|book\ motocross\ credit\ benefit|book\ motocross\ credit\ benefits|reserve\ motocross\ credit\ benefit|reserve\ motocross\ credit\ benefits|schedule\ motocross\ credit\ benefit|schedule\ motocross\ credit\ benefits|attend\ motocross\ credit\ benefit|attend\ motocross\ credit\ benefits|motocross\ credit\ benefit\ \&\ prizes|motocross\ credit\ benefits\ \&\ prizes|motocross\ credit\ benefit\ \+\ prizes|motocross\ credit\ benefits\ \+\ prizes|motocross\ credit\ benefit\ \&\ gifts|motocross\ credit\ benefits\ \&\ gifts|motocross\ credit\ benefit\ \+\ gifts|motocross\ credit\ benefits\ \+\ gifts|motocross\ credit\ benefit\ \&\ treats|motocross\ credit\ benefits\ \&\ treats|motocross\ credit\ benefit\ \+\ treats|motocross\ credit\ benefits\ \+\ treats|〔motocross\ credit\ benefit〕|〔motocross\ credit\ benefits〕|『motocross\ credit\ benefit』|『motocross\ credit\ benefits』|motocross\ credit\ benefit_|motocross\ credit\ benefits_|motocross\ credit\ benefit>|motocross\ credit\ benefits>|our\ weekly\ motocross\ credit\ benefit|our\ weekly\ motocross\ credit\ benefits|our\ monthly\ motocross\ credit\ benefit|our\ monthly\ motocross\ credit\ benefits|motocross\ credit\ benefits\ of\ \$75|weekly\ motocross\ credit\ benefits\ package|motocross\ credit\ benefit\ for\ casual\ staff|motocross\ credit\ benefits\ for\ casual\ staff|motocross\ credit\ benefit\ for\ agency\ staff|motocross\ credit\ benefits\ for\ agency\ staff|motocross\ credit\ benefit\ for\ associates|motocross\ credit\ benefits\ for\ associates|motocross\ credit\ benefit\ for\ consultants|motocross\ credit\ benefits\ for\ consultants|motocross\ credit\ benefit\ for\ bar\ staff|motocross\ credit\ benefits\ for\ bar\ staff|motocross\ credit\ benefit\ for\ leadership|motocross\ credit\ benefits\ for\ leadership|motocross\ credit\ benefit\ for\ supervisors|motocross\ credit\ benefits\ for\ supervisors|motocross\ credit\ benefit\ of\ 200\ dollars|motocross\ credit\ benefits\ of\ 200\ dollars|motocross\ credit\ benefit\ for\ employees\ only|motocross\ credit\ benefits\ for\ employees\ only|motocross\ credit\ benefit\ up\ to\ \$50|motocross\ credit\ benefits\ up\ to\ \$50|motocross\ credit\ benefit\ \$50|motocross\ credit\ benefits\ \$50|motocross\ credit\ benefit\ \-\ free|motocross\ credit\ benefits\ \-\ free|motocross\ credit\ benefit\ starting\ now|motocross\ credit\ benefits\ starting\ now|unlimited\ motocross\ credit\ benefit|unlimited\ motocross\ credit\ benefits|unlimited\ motocross\ credit\ benefit\ program|full\ motocross\ credit\ benefit|full\ motocross\ credit\ benefits|full\ motocross\ credit\ benefit\ program|comprehensive\ motocross\ credit\ benefit|comprehensive\ motocross\ credit\ benefits|comprehensive\ motocross\ credit\ benefit\ program|onsite\ motocross\ credit\ benefit|onsite\ motocross\ credit\ benefits|onsite\ motocross\ credit\ benefit\ program|on\-site\ motocross\ credit\ benefit|on\-site\ motocross\ credit\ benefits|on\-site\ motocross\ credit\ benefit\ program|motocross\ credit\ benefit\ programme|motocross\ credit\ benefits\ programme|motocross\ credit\ benefit\ programmes|motocross\ credit\ benefit\ \(annual\)|motocross\ credit\ benefits\ \(annual\)|motocross\ credit\ benefit\ covered|motocross\ credit\ benefits\ covered|motocross\ credit\ benefit\ upon\ joining|motocross\ credit\ benefits\ upon\ joining|motocross\ credit\ benefit\ on\ joining|motocross\ credit\ benefit\ when\ you\ join|motocross\ credit\ benefit\ program:|motocross\ credit\ benefit\ program\?|motocross\ credit\ benefits\ program:|\*\*motocross\ credit\ benefit\ program\*\*|\*motocross\ credit\ benefit\ program\*|motocross\ credit\ benefit\ deals|motocross\ credit\ benefit\ offers|motocross\ credit\ benefits\ deals|motocross\ credit\ benefits\ offers|motocross\ credit\ benefit\ included\?|motocross\ credit\ benefits\ included\?|motocross\ credit\ benefit\ guaranteed|motocross\ credit\ benefits\ guaranteed|motocross\ credit\ benefit\ on\ us|motocross\ credit\ benefits\ on\ us|motocross\ credit\ benefit\ too|motocross\ credit\ benefits\ too|motocross\ credit\ benefit\ in\ pay|motocross\ credit\ benefits\ in\ pay|motocross\ credit\ benefit\ \(level\ 2\)|motocross\ credit\ benefits\ \(level\ 2\)|motocross\ credit\ benefit\ level\ 2|motocross\ credit\ benefits\ level\ 2|motocross\ credit\ benefit\ \(level\ 3\)|motocross\ credit\ benefit\ level\ 3|motocross\ credit\ benefit\ \(optional\)|motocross\ credit\ benefits\ \(optional\)|motocross\ credit\ benefit\ \(voluntary\)|motocross\ credit\ benefits\ \(voluntary\)|motocross\ credit\ benefit\ \(elective\)|motocross\ credit\ benefits\ \(elective\)|motocross\ credit\ benefit\ \(extra\)|motocross\ credit\ benefits\ \(extra\)|motocross\ credit\ benefit\ \(bonus\)|motocross\ credit\ benefits\ \(bonus\)|motocross\ credit\ benefit\ \(additional\)|motocross\ credit\ benefits\ \(additional\)|motocross\ credit\ benefit\ \(available\)|motocross\ credit\ benefits\ \(available\)|motocross\ credit\ benefit\ \(offered\)|motocross\ credit\ benefits\ \(offered\)|motocross\ credit\ benefit\ \(provided\)|motocross\ credit\ benefits\ \(provided\)|motocross\ credit\ benefit\ \(complimentary\)|motocross\ credit\ benefits\ \(complimentary\)|motocross\ credit\ benefit\ \(free\ of\ charge\)|motocross\ credit\ benefits\ \(free\ of\ charge\)|motocross\ credit\ benefit\ \(at\ no\ cost\)|motocross\ credit\ benefits\ \(at\ no\ cost\)|motocross\ credit\ benefit\ \(where\ applicable\)|motocross\ credit\ benefits\ \(where\ applicable\)|motocross\ credit\ benefit\ \(subject\ to\ availability\)|motocross\ credit\ benefits\ \(subject\ to\ availability\)|motocross\ credit\ benefit\ \(terms\ apply\)|motocross\ credit\ benefits\ \(terms\ apply\)|motocross\ credit\ benefit\ optional|motocross\ credit\ benefits\ optional|optional\ motocross\ credit\ benefit|optional\ motocross\ credit\ benefits|motocross\ credit\ optional\ benefit|motocross\ credit\ optional\ benefits|motocross\ credit\ benefit\ as\ an\ extra|motocross\ credit\ benefits\ as\ an\ extra|motocross\ credit\ benefit\ as\ a\ bonus|motocross\ credit\ benefits\ as\ a\ bonus|motocross\ credit\ benefit\ where\ applicable|motocross\ credit\ benefits\ where\ applicable|motocross\ credit\ benefit\ subject\ to\ availability|motocross\ credit\ benefits\ subject\ to\ availability|motocross\ credit\ benefit\ terms\ apply|motocross\ credit\ benefits\ terms\ apply|motocross\ credit\ benefit\ at\ no\ extra\ cost|motocross\ credit\ benefits\ at\ no\ extra\ cost|motocross\ credit\ benefit\ free\ of\ charge|motocross\ credit\ benefits\ free\ of\ charge|motocross\ credit\ benefit\ at\ no\ charge|motocross\ credit\ benefits\ at\ no\ charge|motocross\ credit\ benefit\ as\ part\ of\ compensation|motocross\ credit\ benefits\ as\ part\ of\ compensation|motocross\ credit\ benefit\ available\ now|motocross\ credit\ benefits\ available\ now|motocross\ credit\ benefit\ to\ employees|motocross\ credit\ benefits\ to\ employees|motocross\ credit\ benefit\ offering|motocross\ credit\ benefits\ offering|motocross\ credit\ benefit\ as\ well|motocross\ credit\ benefits\ as\ well|motocross\ credit\ benefit\ daily|motocross\ credit\ benefits\ daily|motocross\ credit\ benefit\ at\ work|motocross\ credit\ benefits\ at\ work|motocross\ credit\ benefit\ on\ site|motocross\ credit\ benefits\ on\ site|motocross\ credit\ benefit\ program\ at\ work|motocross\ credit\ benefit\ program\ on\ site|motocross\ credit\ benefit—included|motocross\ credit\ benefits—included|motocross\ credit\ benefit\ \&\ program|motocross\ credit\ benefits\ \&\ program|motocross\ credit\ benefit\ \(no\ cost\)|motocross\ credit\ benefits\ \(no\ cost\)|motocross\ credit\ benefit\ for\ the\ season|motocross\ credit\ benefits\ for\ the\ season|motocross\ credit\ benefit\ annual|motocross\ credit\ benefits\ annual|eligible\ for\ motocross\ credit\ benefit|eligible\ for\ motocross\ credit\ benefits|motocross\ credit\ benefit\ eligible|motocross\ credit\ benefits\ eligible|free\ motocross\ credit\ benefit\ \(optional\)|free\ motocross\ credit\ benefits\ \(optional\)|motocross\ credit\ benefit\ \(perk\)|motocross\ credit\ benefits\ \(perk\)|motocross\ credit\ benefit\ \(yearly\)|motocross\ credit\ benefits\ \(yearly\)|motocross\ credit\ benefit\ \(seasonal\)|motocross\ credit\ benefits\ \(seasonal\)|motocross\ credit\ benefit\ \(unlimited\)|motocross\ credit\ benefits\ \(unlimited\)|motocross\ credit\ benefit\ \(for\ all\)|motocross\ credit\ benefits\ \(for\ all\)|motocross\ credit\ benefit\ \(season\)|motocross\ credit\ benefits\ \(season\)|motocross\ credit\ benefit\ for\ cousin|motocross\ credit\ benefits\ for\ cousin|motocross\ credit\ benefit\ for\ son|motocross\ credit\ benefits\ for\ son|motocross\ credit\ benefit\ for\ daughter|motocross\ credit\ benefits\ for\ daughter|motocross\ credit\ benefit\ for\ brother|motocross\ credit\ benefits\ for\ brother|motocross\ credit\ benefit\ for\ sister|motocross\ credit\ benefits\ for\ sister|motocross\ credit\ benefit\ for\ husband|motocross\ credit\ benefits\ for\ husband|motocross\ credit\ benefit\ for\ wife|motocross\ credit\ benefits\ for\ wife|motocross\ credit\ benefit\ for\ niece|motocross\ credit\ benefits\ for\ niece|motocross\ credit\ benefit\ for\ nephew|motocross\ credit\ benefits\ for\ nephew|motocross\ credit\ benefit\ for\ uncle|motocross\ credit\ benefits\ for\ uncle|motocross\ credit\ benefit\ for\ aunt|motocross\ credit\ benefits\ for\ aunt|motocross\ credit\ benefit\ for\ grandchild|motocross\ credit\ benefits\ for\ grandchild|motocross\ credit\ benefit\ for\ sibling|motocross\ credit\ benefits\ for\ sibling|motocross\ credit\ benefit\ for\ parent|motocross\ credit\ benefits\ for\ parent|motocross\ credit\ benefit\ for\ mother|motocross\ credit\ benefits\ for\ mother|motocross\ credit\ benefit\ for\ father|motocross\ credit\ benefits\ for\ father|motocross\ credit\ benefit\ for\ child|motocross\ credit\ benefits\ for\ child|motocross\ credit\ benefit\ for\ spouse|motocross\ credit\ benefits\ for\ spouse|motocross\ credit\ benefit\ for\ partner|motocross\ credit\ benefits\ for\ partner|motocross\ credit\ benefit\ for\ dependent|motocross\ credit\ benefits\ for\ dependent|motocross\ credit\ benefit\ for\ retiree|motocross\ credit\ benefits\ for\ retiree|motocross\ credit\ benefit\ for\ veteran|motocross\ credit\ benefits\ for\ veteran|motocross\ credit\ benefit\ for\ senior|motocross\ credit\ benefits\ for\ senior|motocross\ credit\ benefit\ for\ grandparent|motocross\ credit\ benefits\ for\ grandparent|motocross\ credit\ benefit\ for\ toddler|motocross\ credit\ benefits\ for\ toddler|motocross\ credit\ benefit\ for\ infant|motocross\ credit\ benefits\ for\ infant|motocross\ credit\ benefit\ for\ baby|motocross\ credit\ benefits\ for\ baby|motocross\ credit\ benefit\ for\ teen|motocross\ credit\ benefits\ for\ teen|motocross\ credit\ benefit\ for\ teenager|motocross\ credit\ benefits\ for\ teenager|motocross\ credit\ benefit\ for\ adult|motocross\ credit\ benefits\ for\ adult|motocross\ credit\ benefit\ for\ woman|motocross\ credit\ benefits\ for\ woman|motocross\ credit\ benefit\ for\ man|motocross\ credit\ benefits\ for\ man|motocross\ credit\ benefit\ for\ girl|motocross\ credit\ benefits\ for\ girl|motocross\ credit\ benefit\ for\ boy|motocross\ credit\ benefits\ for\ boy|motocross\ credit\ benefit\ for\ your\ family|motocross\ credit\ benefits\ for\ your\ family|motocross\ credit\ benefit\ for\ family|motocross\ credit\ benefits\ for\ family|motocross\ credit\ benefit\ for\ your\ friends|motocross\ credit\ benefits\ for\ your\ friends|motocross\ credit\ benefit\ program\ included|motocross\ credit\ benefits\ program\ included|motocross\ credit\ benefit\ package\ included|motocross\ credit\ benefits\ package\ included|motocross\ credit\ benefit\ plan\ included|motocross\ credit\ benefits\ plan\ included|motocross\ credit\ benefit\ for\ coworkers|motocross\ credit\ benefits\ for\ coworkers|motocross\ credit\ benefit\ for\ co\-workers|motocross\ credit\ benefits\ for\ co\-workers|motocross\ credit\ benefit\ for\ coworker|motocross\ credit\ benefits\ for\ coworker|motocross\ credit\ benefit\ tomorrow|motocross\ credit\ benefits\ tomorrow|motocross\ credit\ benefit\ forever|motocross\ credit\ benefits\ forever|motocross\ credit\ benefit\ plus|motocross\ credit\ benefits\ plus|motocross\ credit\ benefit\ tonight|motocross\ credit\ benefits\ tonight|motocross\ credit\ benefit\ always|motocross\ credit\ benefits\ always|motocross\ credit\ benefit\ gym|motocross\ credit\ benefits\ gym|motocross\ credit\ benefit\ \(gym\)|motocross\ credit\ benefits\ \(gym\)|motocross\ credit\ benefit\ for\ friend|motocross\ credit\ benefits\ for\ friend|motocross\ credit\ benefit\ for\ friends|motocross\ credit\ benefits\ for\ friends|motocross\ credit\ benefit\ for\ grandma|motocross\ credit\ benefits\ for\ grandma|motocross\ credit\ benefit\ for\ grandpa|motocross\ credit\ benefits\ for\ grandpa|motocross\ credit\ benefit\ for\ roommate|motocross\ credit\ benefits\ for\ roommate|motocross\ credit\ benefit\ for\ boyfriend|motocross\ credit\ benefits\ for\ boyfriend|motocross\ credit\ benefit\ for\ girlfriend|motocross\ credit\ benefits\ for\ girlfriend|motocross\ credit\ benefit\ of\ \$650|motocross\ credit\ benefits\ of\ \$650|motocross\ credit\ benefit\ worth\ \$650|motocross\ credit\ benefits\ worth\ \$650|motocross\ credit\ benefit\ up\ to\ \$650|motocross\ credit\ benefits\ up\ to\ \$650|motocross\ credit\ benefit\ \$650|motocross\ credit\ benefits\ \$650|motocross\ credit\ benefit\ of\ \$750|motocross\ credit\ benefits\ of\ \$750|motocross\ credit\ benefit\ worth\ \$750|motocross\ credit\ benefits\ worth\ \$750|motocross\ credit\ benefit\ up\ to\ \$750|motocross\ credit\ benefits\ up\ to\ \$750|motocross\ credit\ benefit\ \$750|motocross\ credit\ benefits\ \$750|motocross\ credit\ benefit\ of\ \$850|motocross\ credit\ benefits\ of\ \$850|motocross\ credit\ benefit\ worth\ \$850|motocross\ credit\ benefits\ worth\ \$850|motocross\ credit\ benefit\ up\ to\ \$850|motocross\ credit\ benefits\ up\ to\ \$850|motocross\ credit\ benefit\ \$850|motocross\ credit\ benefits\ \$850|motocross\ credit\ benefit\ \(pool\)|motocross\ credit\ benefits\ \(pool\)|motocross\ credit\ benefit\ \(court\)|motocross\ credit\ benefits\ \(court\)|motocross\ credit\ benefit\ \(field\)|motocross\ credit\ benefits\ \(field\)|motocross\ credit\ benefit\ \(track\)|motocross\ credit\ benefits\ \(track\)|motocross\ credit\ benefit\ \(rink\)|motocross\ credit\ benefits\ \(rink\)|motocross\ credit\ benefit\ \(studio\)|motocross\ credit\ benefits\ \(studio\)|motocross\ credit\ benefit"|motocross\ credit\ benefits"|motocross\ credit\ benefit'|motocross\ credit\ benefits'|motocross\ credit\ benefit\]|motocross\ credit\ benefits\]|motocross\ credit\ benefit\}|motocross\ credit\ benefits\}|motocross\ credit\ benefit”|motocross\ credit\ benefits”|motocross\ credit\ benefit’|motocross\ credit\ benefits’|motocross\ credit\ benefit»|motocross\ credit\ benefits»|employer\ motocross\ credit\ benefit|employer\ motocross\ credit\ benefits|motocross\ credit\ benefit\ paid|motocross\ credit\ benefits\ paid|motocross\ credit\ benefit\ quarterly|motocross\ credit\ benefits\ quarterly|motocross\ credit\ benefit\ 2x\ a\ month|motocross\ credit\ benefits\ 2x\ a\ month|motocross\ credit\ benefit\ 2x\ per\ month|motocross\ credit\ benefits\ 2x\ per\ month|motocross\ credit\ benefit\ 2x\ monthly|motocross\ credit\ benefits\ 2x\ monthly|\-\ motocross\ credit\ benefit|\-\ motocross\ credit\ benefits|•\ motocross\ credit\ benefit|•\ motocross\ credit\ benefits|·\ motocross\ credit\ benefit|·\ motocross\ credit\ benefits|motocross\ credit\ benefit\ —|motocross\ credit\ benefits\ —|motocross\ credit\ benefit\ •|motocross\ credit\ benefits\ •|motocross\ credit\ benefit\ \(sauna\)|motocross\ credit\ benefits\ \(sauna\)|motocross\ credit\ benefit\ \(spa\)|motocross\ credit\ benefits\ \(spa\)|motocross\ credit\ benefit\ sauna|motocross\ credit\ benefits\ sauna|motocross\ credit\ benefit\ spa|motocross\ credit\ benefits\ spa|motocross\ credit\ benefit\ for\ pets|motocross\ credit\ benefits\ for\ pets|motocross\ credit\ benefit\ for\ pet|motocross\ credit\ benefits\ for\ pet|motocross\ credit\ benefit\ plus\ perks|motocross\ credit\ benefits\ plus\ perks|motocross\ credit\ benefit\ plus\ benefits|motocross\ credit\ benefits\ plus\ benefits|motocross\ credit\ benefit\ plus\ extras|motocross\ credit\ benefits\ plus\ extras|motocross\ credit\ benefit\ plus\ rewards|motocross\ credit\ benefits\ plus\ rewards|motocross\ credit\ benefit\ plus\ bonuses|motocross\ credit\ benefits\ plus\ bonuses|motocross\ credit\ benefit\ of\ \$450|motocross\ credit\ benefits\ of\ \$450|motocross\ credit\ benefit\ worth\ \$450|motocross\ credit\ benefits\ worth\ \$450|motocross\ credit\ benefit\ up\ to\ \$450|motocross\ credit\ benefits\ up\ to\ \$450|motocross\ credit\ benefit\ \$450|motocross\ credit\ benefits\ \$450|motocross\ credit\ benefit\ of\ \$550|motocross\ credit\ benefits\ of\ \$550|motocross\ credit\ benefit\ worth\ \$550|motocross\ credit\ benefits\ worth\ \$550|motocross\ credit\ benefit\ up\ to\ \$550|motocross\ credit\ benefits\ up\ to\ \$550|motocross\ credit\ benefit\ \$550|motocross\ credit\ benefits\ \$550|motocross\ credit\ benefit\ of\ \$350|motocross\ credit\ benefits\ of\ \$350|motocross\ credit\ benefit\ worth\ \$350|motocross\ credit\ benefits\ worth\ \$350|motocross\ credit\ benefit\ up\ to\ \$350|motocross\ credit\ benefits\ up\ to\ \$350|motocross\ credit\ benefit\ \$350|motocross\ credit\ benefits\ \$350|\$350\ motocross\ credit\ benefit|\$350\ motocross\ credit\ benefits|up\ to\ \$350\ motocross\ credit\ benefit|up\ to\ \$350\ motocross\ credit\ benefits|motocross\ credit\ benefit\ of\ \$1050|motocross\ credit\ benefits\ of\ \$1050|motocross\ credit\ benefit\ worth\ \$1050|motocross\ credit\ benefits\ worth\ \$1050|motocross\ credit\ benefit\ up\ to\ \$1050|motocross\ credit\ benefits\ up\ to\ \$1050|motocross\ credit\ benefit\ \$1050|motocross\ credit\ benefits\ \$1050|\$1050\ motocross\ credit\ benefit|\$1050\ motocross\ credit\ benefits|up\ to\ \$1050\ motocross\ credit\ benefit|up\ to\ \$1050\ motocross\ credit\ benefits|motocross\ credit\ benefit\ for\ dogs|motocross\ credit\ benefits\ for\ dogs|motocross\ credit\ benefit\ for\ cats|motocross\ credit\ benefits\ for\ cats|motocross\ credit\ benefit\ for\ pet\ owners|motocross\ credit\ benefits\ for\ pet\ owners|motocross\ credit\ benefit\ \(dogs\)|motocross\ credit\ benefits\ \(dogs\)|motocross\ credit\ benefit\ \(cats\)|motocross\ credit\ benefits\ \(cats\)|motocross\ credit\ benefit\ 3x\ a\ month|motocross\ credit\ benefits\ 3x\ a\ month|motocross\ credit\ benefit\ 3x\ per\ month|motocross\ credit\ benefits\ 3x\ per\ month|motocross\ credit\ benefit\ 3x\ monthly|motocross\ credit\ benefits\ 3x\ monthly|motocross\ credit\ benefit\ twice\ per\ month|motocross\ credit\ benefits\ twice\ per\ month|motocross\ credit\ benefit\ once\ per\ month|motocross\ credit\ benefits\ once\ per\ month|motocross\ credit\ benefit\ for\ teams|motocross\ credit\ benefits\ for\ teams|motocross\ credit\ benefit\ for\ the\ teams|motocross\ credit\ benefits\ for\ the\ teams|motocross\ credit\ benefit\ payment|motocross\ credit\ benefits\ payment|motocross\ credit\ benefit\ payments|motocross\ credit\ benefits\ payments|motocross\ credit\ benefit\ contribution|motocross\ credit\ benefits\ contribution|motocross\ credit\ benefit\ contributions|motocross\ credit\ benefits\ contributions|motocross\ credit\ benefit\ program\ \$400|motocross\ credit\ benefits\ program\ \$400|motocross\ credit\ benefit\ package\ \$400|motocross\ credit\ benefits\ package\ \$400|motocross\ credit\ benefit\ plan\ \$400|motocross\ credit\ benefits\ plan\ \$400|motocross\ credit\ benefit\ program\ worth\ \$400|motocross\ credit\ benefits\ program\ worth\ \$400|motocross\ credit\ benefit\ package\ worth\ \$400|motocross\ credit\ benefits\ package\ worth\ \$400|free\ motocross\ credit\ benefit\ \$400|free\ motocross\ credit\ benefits\ \$400|motocross\ credit\ benefit\ for\ staff\?|motocross\ credit\ benefits\ for\ staff\?|motocross\ credit\ benefit\ for\ employees\?|motocross\ credit\ benefits\ for\ employees\?|motocross\ credit\ benefit\ for\ staff:|motocross\ credit\ benefits\ for\ staff:|motocross\ credit\ benefit\ for\ employees:|motocross\ credit\ benefits\ for\ employees:|motocross\ credit\ benefit\ for\ team\?|motocross\ credit\ benefits\ for\ team\?|motocross\ credit\ benefit\ for\ teams\?|motocross\ credit\ benefits\ for\ teams\?|motocross\ credit\ benefits\ for\ directors|motocross\ credit\ benefits\ on\ joining|the\ motocross\ credit\ benefits\ for\ employees|motocross\ credit\ benefits\ package\ provided|motocross\ credit\ benefits\ for\ gig\ workers|motocross\ credit\ benefits\ worth\ \$200|motocross\ credit\ benefits\ program\ on\ site|motocross\ credit\ benefit\ \$250|motocross\ credit\ benefit\ for\ ferrets|motocross\ credit\ benefits\ for\ ferrets|motocross\ credit\ benefit\ administration|motocross\ credit\ benefits\ administration|motocross\ credit\ benefit\ provided\ monthly|motocross\ credit\ benefits\ provided\ monthly|motocross\ credit\ benefits\ for\ nurses|motocross\ credit\ benefits\ for\ drivers|motocross\ credit\ benefit\ for\ all\ nurses|motocross\ credit\ benefits\ for\ all\ nurses|motocross\ credit\ benefit\ of\ \$12345|motocross\ credit\ benefits\ of\ \$12345|motocross\ credit\ benefit\ worth\ \$12345|motocross\ credit\ benefits\ worth\ \$12345|motocross\ credit\ benefit\ up\ to\ \$12345|motocross\ credit\ benefits\ up\ to\ \$12345|motocross\ credit\ benefit\ \$12345|motocross\ credit\ benefits\ \$12345|\$12345\ motocross\ credit\ benefit|\$12345\ motocross\ credit\ benefits|up\ to\ \$12345\ motocross\ credit\ benefit|up\ to\ \$12345\ motocross\ credit\ benefits|a\ motocross\-credit\-benefits|a\ motocross\-credit\-benefit\ program|a\ motocross\-credit\-benefits\ program|a\ motocross\-credit\-benefit\ plan|a\ motocross\-credit\-benefits\ plan|a\ motocross\-credit\-benefit\ package|a\ motocross\-credit\-benefits\ package|the\ motocross\-credit\-benefit\ program|the\ motocross\-credit\-benefits\ program|the\ motocross\-credit\-benefit\ plan|the\ motocross\-credit\-benefits\ plan|the\ motocross\-credit\-benefit\ package|the\ motocross\-credit\-benefits\ package|complimentary\ motocross\ credit\ benefit\ for\ volunteers|complimentary\ motocross\ credit\ benefits\ for\ volunteers|complimentary\ motocross\ credit\ benefit\ for\ dependents|complimentary\ motocross\ credit\ benefits\ for\ dependents|complimentary\ motocross\ credit\ benefit\ for\ staff|complimentary\ motocross\ credit\ benefits\ for\ staff|complimentary\ motocross\ credit\ benefit\ for\ employees|complimentary\ motocross\ credit\ benefits\ for\ employees|complimentary\ motocross\-credit\-benefit|complimentary\ motocross\-credit\-benefits|yearly\ motocross\ credit\ benefit\ for\ volunteers|yearly\ motocross\ credit\ benefits\ for\ volunteers|yearly\ motocross\ credit\ benefit\ for\ dependents|yearly\ motocross\ credit\ benefits\ for\ dependents|yearly\ motocross\ credit\ benefit\ for\ staff|yearly\ motocross\ credit\ benefits\ for\ staff|yearly\ motocross\ credit\ benefit\ for\ employees|yearly\ motocross\ credit\ benefits\ for\ employees|yearly\ motocross\-credit\-benefit|yearly\ motocross\-credit\-benefits|motocross\ credit\ benefit\ for\ all\ volunteers|motocross\ credit\ benefits\ for\ all\ volunteers|motocross\ credit\ benefit\ for\ all\ dependents|motocross\ credit\ benefits\ for\ all\ dependents|motocross\ credit\ benefit\ program\ for\ volunteers|motocross\ credit\ benefits\ program\ for\ volunteers|motocross\ credit\ benefit\ program\ for\ dependents|motocross\ credit\ benefits\ program\ for\ dependents|motocross\ credit\ benefit\ plan\ for\ volunteers|motocross\ credit\ benefits\ plan\ for\ volunteers|motocross\ credit\ benefit\ plan\ for\ dependents|motocross\ credit\ benefits\ plan\ for\ dependents|the\ motocross\ credit\-benefit|free\ motocross\-credit\-benefit|free\ motocross\-credit\-benefits|monthly\ motocross\-credit\-benefit|monthly\ motocross\-credit\-benefits|our\ motocross\-credit\-benefit|our\ motocross\-credit\-benefits|your\ motocross\-credit\-benefit|your\ motocross\-credit\-benefits|with\ motocross\-credit\-benefit|with\ motocross\-credit\-benefits|includes\ motocross\-credit\-benefit|includes\ motocross\-credit\-benefits|includes\ a\ motocross\-credit\-benefit|includes\ a\ motocross\-credit\-benefits|includes\ the\ motocross\-credit\-benefit|includes\ the\ motocross\-credit\-benefits|with\ a\ motocross\-credit\-benefit|with\ a\ motocross\-credit\-benefits|with\ the\ motocross\-credit\-benefit|with\ the\ motocross\-credit\-benefits|free\ motocross\ credit\-benefit|free\ motocross\ credit\-benefits|monthly\ motocross\ credit\-benefit|monthly\ motocross\ credit\-benefits|our\ motocross\ credit\-benefit|our\ motocross\ credit\-benefits|motocross\-credit\-benefit\ program|motocross\-credit\-benefits\ program|free\ motocross\-credit\-benefit\ program|monthly\ motocross\-credit\-benefit\ program|motocross\-credit\-benefit\ plan|motocross\-credit\-benefits\ plan|free\ motocross\-credit\-benefit\ plan|monthly\ motocross\-credit\-benefit\ plan|motocross\-credit\-benefit\ package|motocross\-credit\-benefits\ package|free\ motocross\-credit\-benefit\ package|monthly\ motocross\-credit\-benefit\ package|\(motocross\-credit\-benefit\)|\(motocross\-credit\-benefits\)|\(motocross\ credit\ benefits\)|\(motocross\-credit\ benefit\)|\(motocross\-credit\ benefits\)|motocross\-credit\-benefit\.\.\.|motocross\-credit\-benefits\.\.\.|excellent\ motocross\ credit\ benefit|excellent\ motocross\ credit\ benefits|excellent\ motocross\-credit\-benefit|excellent\ motocross\-credit\-benefits|generous\ motocross\-credit\-benefit|generous\ motocross\-credit\-benefits|a\ generous\ motocross\ credit\ benefit|a\ generous\ motocross\ credit\ benefits|a\ generous\ motocross\-credit\-benefit|a\ generous\ motocross\-credit\-benefits|the\ generous\ motocross\ credit\ benefit|the\ generous\ motocross\ credit\ benefits|the\ generous\ motocross\-credit\-benefit|the\ generous\ motocross\-credit\-benefits|great\ motocross\-credit\-benefit|great\ motocross\-credit\-benefits|fantastic\ motocross\ credit\ benefit|fantastic\ motocross\ credit\ benefits|fantastic\ motocross\-credit\-benefit|fantastic\ motocross\-credit\-benefits|amazing\ motocross\-credit\-benefit|amazing\ motocross\-credit\-benefits|superb\ motocross\ credit\ benefit|superb\ motocross\ credit\ benefits|superb\ motocross\-credit\-benefit|superb\ motocross\-credit\-benefits|outstanding\ motocross\-credit\-benefit|outstanding\ motocross\-credit\-benefits|incredible\ motocross\ credit\ benefit|incredible\ motocross\ credit\ benefits|incredible\ motocross\-credit\-benefit|incredible\ motocross\-credit\-benefits|motocross\ credit\ benefit\ provided\ to\ staff|motocross\ credit\ benefits\ provided\ to\ staff|motocross\ credit\ benefit\ provided\ to\ employees|motocross\ credit\ benefits\ provided\ to\ employees|motocross\ credit\ benefit\ provided\ to\ all\ staff|motocross\ credit\ benefits\ provided\ to\ all\ staff|motocross\ credit\ benefit\ provided\ to\ all\ employees|motocross\ credit\ benefits\ provided\ to\ all\ employees|motocross\ credit\ benefit\ on\ offer|motocross\ credit\ benefits\ on\ offer|motocross\ credit\ benefit\ after\ 30\ days|motocross\ credit\ benefits\ after\ 30\ days|motocross\ credit\ benefit\ after\ 60\ days|motocross\ credit\ benefits\ after\ 60\ days|motocross\ credit\ benefit\ after\ 90\ days|motocross\ credit\ benefits\ after\ 90\ days|motocross\ credit\ benefit\ after\ 3\ months|motocross\ credit\ benefits\ after\ 3\ months|motocross\ credit\ benefit\ after\ six\ months|motocross\ credit\ benefits\ after\ six\ months|motocross\ credit\ benefits\ worth\ \$500|motocross\ credit\ benefits\ worth\ \$100|motocross\ credit\ benefit\ valued\ at\ \$500|motocross\ credit\ benefits\ valued\ at\ \$500|motocross\ credit\ benefit\ worth\ 500|motocross\ credit\ benefits\ worth\ 500|motocross\ credit\ benefit\ worth\ 500\ dollars|motocross\ credit\ benefits\ worth\ 500\ dollars|a\ motocross\ credit\ benefit\ on\ offer|the\ motocross\ credit\ benefit\ on\ offer|motocross﻿credit﻿benefit|motocross﻿credit﻿benefits|motocross\ credit﻿benefit|motocross\ credit﻿benefits|motocross﻿credit\ benefit|plus\ a\ motocross\ credit\ benefit|plus\ a\ motocross\ credit\ benefits|plus\ a\ motocross\-credit\-benefit|plus\ a\ motocross\-credit\-benefits|also\ a\ motocross\ credit\ benefit|also\ a\ motocross\ credit\ benefits|also\ a\ motocross\-credit\-benefit|also\ a\ motocross\-credit\-benefits|plus\ the\ motocross\ credit\ benefit|plus\ the\ motocross\ credit\ benefits|plus\ the\ motocross\-credit\-benefit|plus\ the\ motocross\-credit\-benefits|also\ the\ motocross\ credit\ benefit|also\ the\ motocross\ credit\ benefits|also\ the\ motocross\-credit\-benefit|also\ the\ motocross\-credit\-benefits|plus\ motocross\-credit\-benefit|plus\ motocross\-credit\-benefits|also\ motocross\-credit\-benefit|also\ motocross\-credit\-benefits|motocross\ credit\ benefit\ worth\ up\ to\ \$500|motocross\ credit\ benefits\ worth\ up\ to\ \$500|motocross\ credit\ benefit\ worth\ up\ to\ \$100|motocross\ credit\ benefits\ worth\ up\ to\ \$100|motocross\ credit\ benefit\ worth\ up\ to\ \$250|motocross\ credit\ benefits\ worth\ up\ to\ \$250|motocross\ credit\ benefit\ worth\ up\ to\ \$1000|motocross\ credit\ benefits\ worth\ up\ to\ \$1000|motocross\ credit\ benefit\ worth\ up\ to\ 500\ dollars|motocross\ credit\ benefits\ worth\ up\ to\ 500\ dollars|motocross\ credit\ benefit\ on\ offer\ now|motocross\ credit\ benefits\ on\ offer\ now|motocross\ credit\ benefit\ after\ three\ months|motocross\ credit\ benefits\ after\ three\ months|motocross\ credit\ benefit\ after\ 6\ months|motocross\ credit\ benefits\ after\ 6\ months|motocross\ credit\ benefit\ after\ one\ year|motocross\ credit\ benefits\ after\ one\ year|motocross\ credit\ benefit\ after\ 1\ year|motocross\ credit\ benefits\ after\ 1\ year|motocross\ credit\ benefit\ after\ 12\ months|motocross\ credit\ benefits\ after\ 12\ months|motocross\ credit\ benefit\ from\ day\ 1|motocross\ credit\ benefits\ from\ day\ 1|motocross\ credit\ benefit\ starting\ day\ one|motocross\ credit\ benefits\ starting\ day\ one|motocross\ credit\ benefit\ after\ 90\ days\ of\ employment|motocross\ credit\ benefits\ after\ 90\ days\ of\ employment|motocross\ credit\ benefit\ provided\ to\ all\ team\ members|motocross\ credit\ benefits\ provided\ to\ all\ team\ members|motocross\ credit\ benefits\ for\ all\ team\ members|a\ motocross\ credit\ benefit\ worth\ \$500|the\ motocross\ credit\ benefit\ worth\ \$500|a\ motocross\ credit\ benefits\ on\ offer|the\ motocross\ credit\ benefits\ on\ offer|a\ motocross\ credit\ benefit\ on\ offer\ now|the\ motocross\ credit\ benefit\ on\ offer\ now|plus\ a\ motocross\ credit\ benefit\ program|also\ a\ motocross\ credit\ benefit\ program|motocross\ credit\ benefit\ program\ on\ offer|motocross\ credit\ benefits\ program\ on\ offer|motocross\ credit\ benefit\ perk\ on\ offer|motocross\ credit\ benefits\ perk\ on\ offer)[.!)]?$/.test(x));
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
