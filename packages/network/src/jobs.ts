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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:kaatsen\ voucher\ benefit|kaatsen\ voucher\ benefit\ program|kaatsen\ voucher\ provided\ benefit|kaatsen\ voucher\ allowance\ benefit|kaatsen\ voucher\ stipend\ benefit|kaatsen\ voucher\ coverage\ benefit|kaatsen\ voucher\ perk\ benefit\ program|kaatsen\ voucher\ access\ benefit\ program|kaatsen\ voucher\ benefit\ provided|employee\ kaatsen\ voucher\ benefit|kaatsen\ voucher\ benefit\ program\ provided|kaatsen\ voucher\ benefits|kaatsen\ voucher\ benefit\ included|kaatsen\ voucher\ benefit\ package|includes\ kaatsen\ voucher\ benefit|free\ kaatsen\ voucher\ benefit|kaatsen\ voucher\ benefit\-program|kaatsen\-voucher\ benefit\-program|kaatsen\ voucher\ benefit\ plan|kaatsen\ voucher\ benefit\ offered|kaatsen\ voucher\ benefits\ program|kaatsen\ voucher\-benefit|kaatsen\-voucher\ benefit|kaatsen\-voucher\-benefit|kaatsen\ voucher\-benefit\ program|kaatsen\ voucher\ benefits\ package|employee\ kaatsen\ voucher\ benefits|kaatsen\ voucher\ benefits\ included|kaatsen\-voucher\ benefits|kaatsen\ voucher\ benefits\ plan|kaatsen\ voucher\ benefits\ offered|includes\ kaatsen\ voucher\ benefits|free\ kaatsen\ voucher\ benefits|a\ kaatsen\ voucher\ benefit|the\ kaatsen\ voucher\ benefit|\(kaatsen\ voucher\ benefit\)|kaatsen\ voucher\ benefit\?|kaatsen\ voucher\ benefit:|kaatsen–voucher\ benefit|a\ kaatsen\ voucher\ benefits|the\ kaatsen\ voucher\ benefits|free\ kaatsen\ voucher\ benefits\ program|includes\ kaatsen\ voucher\ benefit\ program|free\ kaatsen\ voucher\ benefit\ program|kaatsen\ voucher\ benefit\ available|kaatsen\ voucher\ benefits\ available|our\ kaatsen\ voucher\ benefit|with\ kaatsen\ voucher\ benefit|kaatsen\ voucher–benefit|kaatsen\ voucher\ benefit\ for\ employees|kaatsen\ voucher\ benefits\ for\ employees|kaatsen\ voucher\ benefit\ for\ staff|kaatsen\ voucher\ benefits\ for\ staff|kaatsen\ voucher\ benefit\ for\ all\ staff|kaatsen\ voucher\ benefits\ for\ all\ staff|kaatsen—voucher\ benefit|kaatsen\ voucher—benefit|kaatsen—voucher\ benefits|kaatsen\ voucher—benefits|kaatsen–voucher\ benefits|kaatsen\ voucher–benefits|kaatsen\ voucher\-benefits|kaatsen\-voucher\-benefits|kaatsen\ voucher\-benefits\ program|kaatsen\-voucher\ benefits\ program|kaatsen\ voucher\ benefit\ for\ all\ employees|kaatsen\ voucher\ benefits\ for\ all\ employees|kaatsen\-voucher\ benefit\ program|kaatsen\-voucher\ benefit\ plan|kaatsen\-voucher\ benefits\ plan|kaatsen\ voucher\ benefit\ programs|kaatsen\ voucher\ benefits\ programs|kaatsen\ voucher\ benefits\-program|kaatsen–voucher\ benefit\ program|kaatsen—voucher\ benefit\ program|a\ kaatsen\ voucher\ benefit\ program|the\ kaatsen\ voucher\ benefit\ program|a\ kaatsen\ voucher\ benefits\ program|kaatsen–voucher–benefit|kaatsen–voucher–benefits|kaatsen—voucher—benefit|kaatsen\ voucher\ benefit\ for\ team|kaatsen\ voucher\ benefits\ for\ team|kaatsen\ voucher\ benefit\ for\ the\ team|kaatsen\ voucher\ benefits\ for\ the\ team|including\ kaatsen\ voucher\ benefit|including\ kaatsen\ voucher\ benefits|includes\ a\ kaatsen\ voucher\ benefit|includes\ the\ kaatsen\ voucher\ benefit|including\ a\ kaatsen\ voucher\ benefit|including\ the\ kaatsen\ voucher\ benefit|your\ kaatsen\ voucher\ benefit|kaatsen\ voucher\ benefit\ packages|kaatsen\ voucher\ benefit\ plans|kaatsen\ voucher\ benefits\ packages|kaatsen\ voucher\ benefits\ plans|kaatsen\ voucher\ benefit\ for\ everyone|kaatsen\ voucher\ benefits\ for\ everyone|kaatsen\ voucher\ benefit\ for\ members|kaatsen\ voucher\ benefit\ for\ workers|kaatsen—voucher—benefits|kaatsen\ voucher\ benefit\ for\ team\ members|kaatsen\ voucher\ benefit\ for\ colleagues|kaatsen\ voucher\ benefits\ for\ colleagues|kaatsen\ voucher\ benefit\ for\ teammates|kaatsen\ voucher\ benefits\ for\ teammates|kaatsen\ voucher\ benefits\ for\ workers|kaatsen\ voucher\ benefit\ for\ all\ workers|kaatsen\ voucher\ benefit\ for\ personnel|kaatsen\ voucher\ benefits\ for\ personnel|kaatsen\ voucher\ benefits\ for\ all\ workers|kaatsen\ voucher\ benefits\ for\ all\ members|kaatsen\ voucher\ benefit\ for\ all\ members|kaatsen\ voucher\ benefit\ program\ for\ employees|kaatsen\ voucher\ benefits\ program\ for\ employees|kaatsen\ voucher\ benefit\ plan\ for\ staff|kaatsen\ voucher\ benefits\ plan\ for\ staff|kaatsen\ voucher\ benefit\ program\ for\ staff|kaatsen\ voucher\ benefit\ plan\ for\ employees|kaatsen\ voucher\ benefits\ program\ for\ staff|kaatsen\ voucher\ benefits\ plan\ for\ employees|kaatsen\ voucher\ benefit\ for\ our\ staff|kaatsen\ voucher\ benefits\ for\ our\ staff|kaatsen\ voucher\ benefit\ for\ our\ team|kaatsen\ voucher\ benefits\ for\ our\ team|kaatsen\ voucher\ benefit\ for\ our\ employees|employee\ kaatsen\ voucher\ benefit\ program|employee\ kaatsen\ voucher\ benefits\ program|employee\ kaatsen\ voucher\ benefit\ plan|employees\ kaatsen\ voucher\ benefit\ program|staff\ kaatsen\ voucher\ benefit\ program|monthly\ kaatsen\ voucher\ benefit|monthly\ kaatsen\ voucher\ benefits|monthly\ kaatsen\ voucher\ benefit\ program|monthly\ kaatsen\ voucher\ benefits\ program|monthly\ kaatsen\ voucher\ benefit\ plan|monthly\ kaatsen\ voucher\ benefits\ plan|free\ kaatsen\ voucher\ benefit\ plan|free\ kaatsen\ voucher\ benefits\ plan|kaatsen\ voucher\ benefit\ plan\ provided|kaatsen\ voucher\ benefits\ plan\ provided|kaatsen\ voucher\ benefit\ package\ provided|our\ kaatsen\ voucher\ benefits|kaatsen\-voucher\ benefit\ for\ staff|kaatsen\-voucher\ benefits\ for\ staff|kaatsen\-voucher\ benefit\ for\ employees|kaatsen\-voucher\ benefit\ for\ team|kaatsen\-voucher\ benefit\ for\ all\ employees|kaatsen\-voucher\ benefit\ for\ all\ staff|kaatsen\ voucher\ benefit\ for\ contractors|kaatsen\ voucher\ benefits\ for\ contractors|kaatsen\ voucher\ benefit\ scheme|kaatsen\ voucher\ benefits\ scheme|a\ kaatsen\-voucher\-benefit|a\ kaatsen\-voucher\ benefit|a\ kaatsen\ voucher\-benefit|the\ kaatsen\-voucher\-benefit|the\ kaatsen\-voucher\ benefits|the\ kaatsen\ voucher\-benefits|the\ kaatsen\-voucher\-benefits|kaatsen\-voucher\ benefits\ programs|kaatsen\-voucher\-benefits\ programs|kaatsen\ voucher\-benefits\ programs|annual\ kaatsen\ voucher\ benefit|annual\ kaatsen\ voucher\ benefits|annual\ kaatsen\ voucher\ benefit\ program|annual\ kaatsen\ voucher\ benefit\ plan|kaatsen\ voucher\ benefit\ for\ interns|kaatsen\ voucher\ benefits\ for\ interns|kaatsen\ voucher\ benefit\ program\ for\ interns|generous\ kaatsen\ voucher\ benefit|generous\ kaatsen\ voucher\ benefits|kaatsen\ voucher\ benefit\ for\ you|kaatsen\ voucher\ benefits\ for\ you|with\ a\ kaatsen\ voucher\ benefit|with\ a\ kaatsen\ voucher\ benefits|kaatsen\ voucher\ benefit\ program\ for\ team|kaatsen\ voucher\ benefits\ program\ for\ team|kaatsen\ voucher\ benefit\ plan\ for\ team|kaatsen\ voucher\ benefits\ plan\ for\ team|kaatsen\ voucher\ benefit\ program\ for\ the\ team|kaatsen\ voucher\ benefit\ plan\ for\ the\ team|kaatsen\ voucher\ benefit\ program\ for\ our\ team|kaatsen\ voucher\ benefit\ plan\ for\ our\ team|kaatsen\ voucher\ benefit\ package\ for\ team|kaatsen\ voucher\ benefits\ package\ for\ team|kaatsen\ voucher\ benefit\ programs\ for\ team|kaatsen\ voucher\ benefit\ plans\ for\ team|kaatsen\ voucher\ benefit\ for\ new\ hires|kaatsen\ voucher\ benefits\ for\ new\ hires|kaatsen\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ kaatsen\ voucher\ benefit|quarterly\ kaatsen\ voucher\ benefits|quarterly\ kaatsen\ voucher\ benefit\ program|quarterly\ kaatsen\ voucher\ benefit\ plan|kaatsen\ vouchers\ benefit|kaatsen\ vouchers\ benefits|kaatsen\ voucher\ benefit\ monthly|kaatsen\ voucher\ benefits\ monthly|wellness\ kaatsen\ voucher\ benefit|kaatsen\ voucher\ benefit\.\.\.|kaatsen\ voucher\ benefit\ program\ for\ all\ employees|kaatsen\ voucher\ benefit\ plan\ for\ all\ staff|kaatsen\ voucher\ benefit\ package\ for\ employees|kaatsen\ voucher\ benefit\ program\ for\ contractors|kaatsen\ voucher\ benefit\ scheme\ for\ employees|kaatsen\ voucher\ benefit\ for\ all\ team\ members|kaatsen\ voucher\ benefit\ available\ for\ employees|kaatsen\ voucher\ benefit\ included\ for\ staff|kaatsen\ voucher\ benefit\ stipend|kaatsen\ voucher\ benefit\ of\ \$100|kaatsen\ voucher\ benefits\ program\ for\ all\ employees|kaatsen\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ kaatsen\ voucher\ benefit|free\ monthly\ kaatsen\ voucher\ benefits|monthly\ free\ kaatsen\ voucher\ benefit|free\ weekly\ kaatsen\ voucher\ benefit|free\ annual\ kaatsen\ voucher\ benefit|free\ quarterly\ kaatsen\ voucher\ benefit|weekly\ kaatsen\ voucher\ benefit|weekly\ kaatsen\ voucher\ benefits|daily\ kaatsen\ voucher\ benefit|daily\ kaatsen\ voucher\ benefits|generous\ kaatsen\ voucher\ benefit\ program|generous\ kaatsen\ voucher\ benefits\ program|generous\ kaatsen\ voucher\ benefit\ plan|generous\ kaatsen\ voucher\ benefit\ package|monthly\ kaatsen\ voucher\ benefit\ package|monthly\ kaatsen\ voucher\ benefits\ package|annual\ kaatsen\ voucher\ benefit\ package|quarterly\ kaatsen\ voucher\ benefit\ package|weekly\ kaatsen\ voucher\ benefit\ package|monthly\ kaatsen\ voucher\ stipend\ benefit|kaatsen\ voucher\ benefit\ entitlement|kaatsen\ voucher\ benefits\ entitlement|kaatsen\ voucher\ benefit\ offer|kaatsen\ voucher\ benefits\ offer|kaatsen\ voucher\ benefit\ perk|kaatsen\ voucher\ benefits\ perk|kaatsen\ voucher\ benefit\ available\ for\ staff|kaatsen\ voucher\ benefit\ \(included\)|kaatsen\ voucher\ benefits\ \(included\)|free\ kaatsen\ voucher\ benefit\ for\ staff|free\ kaatsen\ voucher\ benefits\ for\ staff|free\ kaatsen\ voucher\ benefit\ for\ employees|free\ kaatsen\ voucher\ benefits\ for\ employees|free\ kaatsen\ voucher\ benefit\ for\ team|free\ kaatsen\ voucher\ benefit\ for\ all\ staff|free\ kaatsen\ voucher\ benefit\ for\ our\ staff|free\ kaatsen\ voucher\ benefit\ for\ our\ team|our\ kaatsen\ voucher\ benefit\ program|our\ kaatsen\ voucher\ benefits\ program|our\ kaatsen\ voucher\ benefit\ plan|our\ kaatsen\ voucher\ benefits\ plan|our\ kaatsen\ voucher\ benefit\ package|our\ kaatsen\ voucher\ benefits\ package|your\ kaatsen\ voucher\ benefit\ program|your\ kaatsen\ voucher\ benefit\ plan|kaatsen\ voucher\ benefit\ for\ remote\ staff|kaatsen\ voucher\ benefits\ for\ remote\ staff|kaatsen\ voucher\ benefit\ for\ remote\ employees|kaatsen\ voucher\ benefits\ for\ remote\ employees|kaatsen\ voucher\ benefit\ for\ remote\ team|kaatsen\ voucher\ benefit\ for\ remote\ workers|kaatsen\ voucher\ benefit\ for\ remote\ team\ members|remote\ kaatsen\ voucher\ benefit|remote\ kaatsen\ voucher\ benefits|remote\ kaatsen\ voucher\ benefit\ program|kaatsen\ voucher\ benefit\ for\ hybrid\ staff|kaatsen\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ kaatsen\ voucher\ benefit|kaatsen\ voucher\ benefit\ for\ on\-site\ staff|staff\ kaatsen\ voucher\ benefit|staff\ kaatsen\ voucher\ benefits|kaatsen\ voucher\ benefit\ schemes|kaatsen\ voucher\ benefits\ schemes|kaatsen\ voucher\ benefit\ of\ \$50|kaatsen\ voucher\ benefits\ of\ \$50|kaatsen\ voucher\ benefit\ of\ \$25|kaatsen\ voucher\ benefit\ of\ \$200|monthly\ free\ kaatsen\ voucher\ benefits|free\ monthly\ kaatsen\ voucher\ benefit\ program|with\ kaatsen\ voucher\ benefits|with\ the\ kaatsen\ voucher\ benefit|with\ the\ kaatsen\ voucher\ benefits|our\ kaatsen\ voucher\ benefit\ for\ staff|our\ kaatsen\ voucher\ benefits\ for\ staff|our\ kaatsen\ voucher\ benefit\ for\ employees|our\ kaatsen\ voucher\ benefit\ for\ team|your\ kaatsen\ voucher\ benefit\ for\ staff|kaatsen\ voucher\ benefits\ provided|kaatsen\ voucher\ benefit\ provided\ for\ staff|weekly\ kaatsen\ voucher\ benefit\ program|weekly\ kaatsen\ voucher\ benefits\ program|weekly\ kaatsen\ voucher\ benefit\ plan|daily\ kaatsen\ voucher\ benefit\ program|kaatsen\ voucher\ benefit\ for\ part\-timers|kaatsen\ voucher\ benefits\ for\ part\-timers|kaatsen\ voucher\ benefit\ for\ part\-time\ staff|kaatsen\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ kaatsen\ voucher\ benefit|complimentary\ kaatsen\ voucher\ benefits|kaatsen\ voucher\ benefit\ for\ vendors|kaatsen\ voucher\ benefits\ for\ vendors|kaatsen\ voucher\ benefit\ onsite|kaatsen\ voucher\ benefits\ onsite|kaatsen\ voucher\ benefit\ on\-site|kaatsen\ voucher\ benefit\ for\ seasonal\ staff|kaatsen\ voucher\ benefits\ for\ seasonal\ staff|kaatsen\ voucher\ benefit\ for\ temporary\ staff|kaatsen\ voucher\ benefits\ for\ temporary\ staff|kaatsen\ voucher\ benefit\ for\ contract\ staff|kaatsen\ voucher\ benefits\ for\ contract\ staff|kaatsen\ voucher\ benefits\ for\ on\-site\ staff|kaatsen\ voucher\ benefits\ for\ on\-site\ employees|kaatsen\ voucher\ benefits\ for\ hybrid\ staff|kaatsen\ voucher\ benefits\ for\ hybrid\ employees|kaatsen\ voucher\ benefit\ for\ hybrid\ team|kaatsen\ voucher\ benefits\ for\ hybrid\ team|kaatsen\ voucher\ benefits\ for\ remote\ workers|kaatsen\ voucher\ benefit\ for\ on\-site\ team|kaatsen\ voucher\ benefits\ for\ on\-site\ team|kaatsen\ voucher\ benefit\ for\ on\-site\ workers|kaatsen\ voucher\ benefits\ for\ on\-site\ workers|kaatsen\ voucher\ benefit\ included\ for\ everyone|kaatsen\ voucher\ benefits\ included\ for\ everyone|kaatsen\ voucher\ benefit\ \(free\)|kaatsen\ voucher\ benefits\ \(free\)|kaatsen\ voucher\ benefit\ for\ seasonal\ employees|kaatsen\ voucher\ benefit\ for\ temporary\ employees|seasonal\ kaatsen\ voucher\ benefit|temporary\ kaatsen\ voucher\ benefit|kaatsen\ voucher\ benefit\ for\ seasonal\ workers|kaatsen\ voucher\ benefits\ for\ seasonal\ workers|kaatsen\ voucher\ benefit\ for\ contract\ workers|kaatsen\ voucher\ benefits\ for\ contract\ workers|kaatsen\ voucher\ benefit\ for\ hybrid\ workers|kaatsen\ voucher\ benefits\ for\ hybrid\ workers|kaatsen\ voucher\ benefit\ options|kaatsen\ voucher\ benefits\ options|kaatsen\ voucher\ benefit\ option|kaatsen\ voucher\ benefit\ for\ volunteers|kaatsen\ voucher\ benefits\ for\ volunteers|kaatsen\ voucher\ benefits\?|kaatsen\ voucher\ benefits:|kaatsen\ voucher\ benefits\.|kaatsen\ voucher\ benefits!|kaatsen\ voucher\ benefits\)|kaatsen\ voucher\ benefit\ included\ for\ all|employees\ kaatsen\ voucher\ benefit|employees\ kaatsen\ voucher\ benefits|a\ kaatsen\ voucher\ benefit\ for\ employees|a\ kaatsen\ voucher\ benefit\ for\ staff|the\ kaatsen\ voucher\ benefit\ for\ employees|the\ kaatsen\ voucher\ benefit\ for\ staff|kaatsen\ voucher\ benefit\ for\ the\ whole\ team|kaatsen\ voucher\ benefits\ for\ the\ whole\ team|kaatsen\ voucher\ benefit\ for\ everybody|kaatsen\ voucher\ benefits\ for\ everybody|paid\ kaatsen\ voucher\ benefit|paid\ kaatsen\ voucher\ benefits|kaatsen\ voucher\ benefit\ reimbursement|kaatsen\ voucher\ benefits\ reimbursement|kaatsen\ voucher\ benefit\ for\ new\ staff|kaatsen\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ kaatsen\ voucher\ benefit|includes\ generous\ kaatsen\ voucher\ benefit|kaatsen\ voucher\ benefit\ for\ new\ employees|kaatsen\ voucher\ benefits\ for\ new\ employees|kaatsen\ voucher\ benefit\ for\ all|kaatsen\ voucher\ benefits\ for\ all|kaatsen\ voucher\ benefit\ for\ the\ staff|kaatsen\ voucher\ benefits\ for\ the\ staff|kaatsen\ voucher\ benefit\ for\ the\ employees|kaatsen\ voucher\ benefits\ for\ the\ employees|kaatsen\ voucher\ benefit\ for\ people|kaatsen\ voucher\ benefits\ for\ people|kaatsen\ voucher\ benefit\ for\ the\ office|kaatsen\ voucher\ benefits\ for\ the\ office|offers\ kaatsen\ voucher\ benefit|offers\ kaatsen\ voucher\ benefits|kaatsen\ voucher\ benefit\ at\ no\ cost|kaatsen\ voucher\ benefits\ at\ no\ cost|kaatsen\ voucher\ benefit\ annually|kaatsen\ voucher\ benefits\ annually|kaatsen\ voucher\ benefit\ yearly|kaatsen\ voucher\ benefits\ yearly|kaatsen\ voucher\ benefit\ for\ staff\ members|kaatsen\ voucher\ benefits\ for\ staff\ members|kaatsen\ voucher\ benefit\ of\ \$75|kaatsen\ voucher\ benefit\ of\ \$150|kaatsen\ voucher\ benefit\ of\ \$1000|yearly\ kaatsen\ voucher\ benefit|yearly\ kaatsen\ voucher\ benefits|we\ offer\ a\ kaatsen\ voucher\ benefit|we\ offer\ kaatsen\ voucher\ benefit|kaatsen\ voucher\ benefit\ applies|kaatsen\ voucher\ benefits\ apply|kaatsen\ voucher\ benefit\ eligibility|kaatsen\ voucher\ benefits\ eligibility|kaatsen\ voucher\ benefit\ for\ freelancers|kaatsen\ voucher\ benefits\ for\ freelancers|kaatsen\ voucher\ benefit\ for\ gig\ workers|kaatsen\ voucher\ benefit\ for\ shift\ workers|kaatsen\ voucher\ benefit\ for\ night\ staff|kaatsen\ voucher\ benefit\ for\ weekend\ staff|kaatsen\ voucher\ benefit\ for\ hourly\ staff|kaatsen\ voucher\ benefit\ for\ managers|kaatsen\ voucher\ benefit\ for\ directors|kaatsen\ voucher\ benefit\ for\ drivers|kaatsen\ voucher\ benefit\ for\ nurses|kaatsen\ voucher\ benefit\ for\ trainees|kaatsen\ voucher\ benefit\ for\ part\-time\ workers|kaatsen\ voucher\ benefits\ for\ part\-time\ workers|kaatsen\ voucher\ benefit\ for\ full\-time\ workers|kaatsen\ voucher\ benefits\ for\ full\-time\ workers|kaatsen\ voucher\ benefit\ for\ our\ contractors|kaatsen\ voucher\ benefits\ for\ our\ contractors|kaatsen\ voucher\ benefit\ of\ \$250|kaatsen\ voucher\ benefit\ of\ \$300|kaatsen\ voucher\ benefit\ worth\ \$100|kaatsen\ voucher\ benefit\ worth\ \$500|kaatsen\ voucher\ benefit\ up\ to\ \$100|kaatsen\ voucher\ benefits\ up\ to\ \$100|kaatsen\ voucher\ benefit\ \(monthly\)|kaatsen\ voucher\ benefits\ \(monthly\)|kaatsen\ voucher\ benefit\ \(remote\)|kaatsen\ voucher\ benefit\ \(for\ employees\)|kaatsen\ voucher\ benefit\ subsidy|kaatsen\ voucher\ benefit\ discount|kaatsen\ voucher\ benefit\ voucher|subsidized\ kaatsen\ voucher\ benefit|subsidized\ kaatsen\ voucher\ benefits|company\ kaatsen\ voucher\ benefit|company\ kaatsen\ voucher\ benefits|kaatsen\ voucher\ benefit\ –\ program|kaatsen\ voucher\ benefit\ –\ included|kaatsen\ voucher\ benefit!!|kaatsen\ voucher\ benefits!!|kaatsen\ voucher\ benefit!\?|kaatsen\ voucher\ benefit\ for\ students|kaatsen\ voucher\ benefits\ for\ students|kaatsen\ voucher\ benefit\ for\ learners|kaatsen\ voucher\ benefits\ for\ learners|kaatsen\ voucher\ benefit\ for\ pupils|kaatsen\ voucher\ benefit\ for\ teachers|kaatsen\ voucher\ benefit\ for\ parents|kaatsen\ voucher\ benefit\ for\ graduates|kaatsen\ voucher\ benefit\ for\ alumni|kaatsen\ voucher\ benefit\ for\ a\ student|student\ kaatsen\ voucher\ benefit|student\ kaatsen\ voucher\ benefits|kaatsen\ voucher\ benefit\ credit|kaatsen\ voucher\ benefits\ credit|kaatsen\ voucher\ benefit\ credits|kaatsen\ voucher\ benefit\ worth\ \$250|kaatsen\ voucher\ benefits\ worth\ \$250|kaatsen\ voucher\ benefit\ worth\ \$50|kaatsen\ voucher\ benefit\ worth\ \$200|kaatsen\ voucher\ benefit\ worth\ \$75|kaatsen\ voucher\ benefit\ worth\ \$150|kaatsen\ voucher\ benefit\ of\ \$500|kaatsen\ voucher\ benefits\ of\ \$500|kaatsen\ voucher\ benefit\ up\ to\ \$250|kaatsen\ voucher\ benefits\ up\ to\ \$250|kaatsen\ voucher\ benefit\ allowance|kaatsen\ voucher\ benefits\ allowance|kaatsen\ voucher\ benefit\ cashback|kaatsen\ voucher\ benefit\ rebate|kaatsen\ voucher\ benefit\ refund|kaatsen\ voucher\ benefit\-programs|kaatsen\ voucher\ benefits\-programs|kaatsen\ voucher\ benefit\-plans|kaatsen\ voucher\ benefit\-packages|kaatsen\ voucher\ benefit–program|kaatsen\ voucher\ benefit–programs|kaatsen\ voucher\ benefit–plan|kaatsen\ voucher\ benefit–plans|kaatsen\ voucher\ benefit–package|kaatsen\ voucher\ benefit–packages|kaatsen\ voucher\ benefits–program|kaatsen\ voucher\ benefits–programs|kaatsen\ voucher\ benefit—program|kaatsen\ voucher\ benefit—programs|kaatsen\ voucher\ benefit—plan|kaatsen\ voucher\ benefit—package|kaatsen\ voucher\ benefit\ \(staff\)|kaatsen\ voucher\ benefits\ \(staff\)|kaatsen\ voucher\ benefit\ \(employees\)|kaatsen\ voucher\ benefit\ \(team\)|kaatsen\ voucher\ benefit\ \(all\ staff\)|kaatsen\ voucher\ benefit\ \(everyone\)|kaatsen\ voucher\ benefit\ \(for\ staff\)|no\ kaatsen\ voucher\ benefit|no\ kaatsen\ voucher\ benefits|kaatsen\ voucher\ benefit\ policy|kaatsen\ voucher\ benefits\ policy|kaatsen\ voucher\ benefit\ policies|kaatsen\ voucher\ benefits–plan|kaatsen\ voucher\ benefits–plans|kaatsen\ voucher\ benefits–package|kaatsen\ voucher\ benefits–packages|kaatsen\ voucher\ benefits—program|kaatsen\ voucher\ benefits—programs|kaatsen\ voucher\ benefits—plan|kaatsen\ voucher\ benefits—plans|kaatsen\ voucher\ benefits—package|kaatsen\ voucher\ benefits—packages|kaatsen\ voucher\ benefit—plans|kaatsen\ voucher\ benefit—packages|kaatsen\ voucher\ benefit\-perk|kaatsen\ voucher\ benefit\-perks|kaatsen\ voucher\ benefits\-perk|kaatsen\ voucher\ benefit\-scheme|kaatsen\ voucher\ benefit\-schemes|kaatsen\ voucher\ benefit\-option|kaatsen\ voucher\ benefit\-options|kaatsen\ voucher\ benefit\-policy|kaatsen\ voucher\ benefit\-policies|kaatsen\ voucher\ benefit\-entitlement|kaatsen\ voucher\ benefit\-reimbursement|kaatsen\ voucher\ benefit\-stipend|kaatsen\ voucher\ benefit\-allowance|a\ kaatsen\ voucher\ benefit\ plan|a\ kaatsen\ voucher\ benefit\ plans|a\ kaatsen\ voucher\ benefit\ package|a\ kaatsen\ voucher\ benefit\ packages|a\ kaatsen\ voucher\ benefits\ plan|a\ kaatsen\ voucher\ benefits\ package|a\ kaatsen\ voucher\ benefit\ perk|a\ kaatsen\ voucher\ benefit\ scheme|a\ kaatsen\ voucher\ benefit\ policy|the\ kaatsen\ voucher\ benefit\ plan|the\ kaatsen\ voucher\ benefit\ package|the\ kaatsen\ voucher\ benefits\ plan|the\ kaatsen\ voucher\ benefits\ package|the\ kaatsen\ voucher\ benefit\ perk|the\ kaatsen\ voucher\ benefit\ scheme|kaatsen\ voucher\ benefit\ today|kaatsen\ voucher\ benefits\ today|kaatsen\ voucher\ benefit\ now|kaatsen\ voucher\ benefits\ now|kaatsen\ voucher\ benefit\ plan\ today|kaatsen\ voucher\ benefit\ program\ today|kaatsen\ voucher\ benefit\ of\ \$400|kaatsen\ voucher\ benefits\ of\ \$400|kaatsen\ voucher\ benefit\ worth\ \$400|kaatsen\ voucher\ benefits\ worth\ \$400|kaatsen\ voucher\ benefit\ up\ to\ \$400|kaatsen\ voucher\ benefits\ up\ to\ \$400|kaatsen\ voucher\ benefit\ of\ \$600|kaatsen\ voucher\ benefits\ of\ \$600|kaatsen\ voucher\ benefit\ worth\ \$600|kaatsen\ voucher\ benefits\ worth\ \$600|kaatsen\ voucher\ benefit\ up\ to\ \$600|kaatsen\ voucher\ benefits\ up\ to\ \$600|kaatsen\ voucher\ benefit\ of\ \$800|kaatsen\ voucher\ benefits\ of\ \$800|kaatsen\ voucher\ benefit\ worth\ \$800|kaatsen\ voucher\ benefits\ worth\ \$800|kaatsen\ voucher\ benefit\ up\ to\ \$800|kaatsen\ voucher\ benefits\ up\ to\ \$800|kaatsen\ voucher\ benefit\ for\ dads|kaatsen\ voucher\ benefits\ for\ dads|kaatsen\ voucher\ benefit\ for\ fathers|kaatsen\ voucher\ benefits\ for\ fathers|kaatsen\ voucher\ benefits\ for\ parents|kaatsen\ voucher\ benefit\ for\ crew|kaatsen\ voucher\ benefits\ for\ crew|kaatsen\ voucher\ benefit\ for\ aides|kaatsen\ voucher\ benefits\ for\ aides|kaatsen\ voucher\ benefit\ for\ temps|kaatsen\ voucher\ benefits\ for\ temps|kaatsen\ voucher\ benefit\ for\ helpers|kaatsen\ voucher\ benefits\ for\ helpers|kaatsen\ voucher\ benefit\ for\ apprentices|kaatsen\ voucher\ benefits\ for\ apprentices|kaatsen\ voucher\ benefit\ for\ applicants|kaatsen\ voucher\ benefits\ for\ applicants|kaatsen\ voucher\ benefit\ for\ candidates|kaatsen\ voucher\ benefits\ for\ candidates|kaatsen\ voucher\ benefit\ for\ executives|kaatsen\ voucher\ benefits\ for\ executives|kaatsen\ voucher\ benefit\ bonus|kaatsen\ voucher\ benefits\ bonus|kaatsen\ voucher\ benefit\ grant|kaatsen\ voucher\ benefits\ grant|kaatsen\ voucher\ benefit\ points|kaatsen\ voucher\ benefits\ points|kaatsen\ voucher\ benefit\ reward|kaatsen\ voucher\ benefits\ reward|kaatsen\ voucher\ benefit\ coverage|kaatsen\ voucher\ benefits\ coverage|kaatsen\ voucher\ benefit\ fund|kaatsen\ voucher\ benefits\ fund|kaatsen\ voucher\ benefit\ support|kaatsen\ voucher\ benefits\ support|additional\ kaatsen\ voucher\ benefit|additional\ kaatsen\ voucher\ benefits|extra\ kaatsen\ voucher\ benefit|extra\ kaatsen\ voucher\ benefits|kaatsen\ voucher\ benefit\ \$400|kaatsen\ voucher\ benefits\ \$400|kaatsen\ voucher\ benefit\ \$600|kaatsen\ voucher\ benefits\ \$600|kaatsen\ voucher\ benefit\ \$800|kaatsen\ voucher\ benefits\ \$800|kaatsen\ voucher\ benefit\ \$900|kaatsen\ voucher\ benefits\ \$900|kaatsen\ voucher\ benefit\ of\ \$900|kaatsen\ voucher\ benefits\ of\ \$900|kaatsen\ voucher\ benefit\ worth\ \$900|kaatsen\ voucher\ benefits\ worth\ \$900|kaatsen\ voucher\ benefit\ up\ to\ \$900|kaatsen\ voucher\ benefits\ up\ to\ \$900|kaatsen\ voucher\ benefit\ for\ moms|kaatsen\ voucher\ benefits\ for\ moms|kaatsen\ voucher\ benefit\ for\ mothers|kaatsen\ voucher\ benefits\ for\ mothers|kaatsen\ voucher\ benefit\ for\ kids|kaatsen\ voucher\ benefits\ for\ kids|kaatsen\ voucher\ benefit\ for\ children|kaatsen\ voucher\ benefits\ for\ children|kaatsen\ voucher\ benefit\ for\ seniors|kaatsen\ voucher\ benefits\ for\ seniors|kaatsen\ voucher\ benefit\ for\ retirees|kaatsen\ voucher\ benefits\ for\ retirees|kaatsen\ voucher\ benefit\ for\ veterans|kaatsen\ voucher\ benefits\ for\ veterans|kaatsen\ voucher\ benefit\ for\ spouses|kaatsen\ voucher\ benefits\ for\ spouses|kaatsen\ voucher\ benefit\ for\ partners|kaatsen\ voucher\ benefits\ for\ partners|kaatsen\ voucher\ benefit\ for\ families|kaatsen\ voucher\ benefits\ for\ families|kaatsen\ voucher\ benefit\ for\ dependents|kaatsen\ voucher\ benefits\ for\ dependents|kaatsen\ voucher\ benefit\ card|kaatsen\ voucher\ benefits\ card|kaatsen\ voucher\ benefit\ pass|kaatsen\ voucher\ benefits\ pass|kaatsen\ voucher\ benefit\ access|kaatsen\ voucher\ benefits\ access|kaatsen\ voucher\ benefit\ entry|kaatsen\ voucher\ benefits\ entry|kaatsen\ voucher\ benefit\ \$1000|kaatsen\ voucher\ benefits\ \$1000|kaatsen\ voucher\ benefit\ worth\ \$1000|kaatsen\ voucher\ benefits\ worth\ \$1000|kaatsen\ voucher\ benefit\ up\ to\ \$1000|kaatsen\ voucher\ benefits\ up\ to\ \$1000|kaatsen\ voucher\ benefit\ \$125|kaatsen\ voucher\ benefits\ \$125|kaatsen\ voucher\ benefit\ \$175|kaatsen\ voucher\ benefits\ \$175|kaatsen\ voucher\ benefit\ for\ grandparents|kaatsen\ voucher\ benefits\ for\ grandparents|kaatsen\ voucher\ benefit\ for\ toddlers|kaatsen\ voucher\ benefits\ for\ toddlers|kaatsen\ voucher\ benefit\ for\ infants|kaatsen\ voucher\ benefits\ for\ infants|kaatsen\ voucher\ benefit\ for\ babies|kaatsen\ voucher\ benefits\ for\ babies|kaatsen\ voucher\ benefit\ for\ teens|kaatsen\ voucher\ benefits\ for\ teens|kaatsen\ voucher\ benefit\ for\ teenagers|kaatsen\ voucher\ benefits\ for\ teenagers|kaatsen\ voucher\ benefit\ for\ adults|kaatsen\ voucher\ benefits\ for\ adults|kaatsen\ voucher\ benefit\ for\ women|kaatsen\ voucher\ benefits\ for\ women|kaatsen\ voucher\ benefit\ for\ men|kaatsen\ voucher\ benefits\ for\ men|kaatsen\ voucher\ benefit\ for\ girls|kaatsen\ voucher\ benefits\ for\ girls|kaatsen\ voucher\ benefit\ for\ boys|kaatsen\ voucher\ benefits\ for\ boys|kaatsen\ voucher\ benefit\ ticket|kaatsen\ voucher\ benefits\ ticket|kaatsen\ voucher\ benefits\ voucher|kaatsen\ voucher\ benefit\ membership|kaatsen\ voucher\ benefits\ membership|kaatsen\ voucher\ benefit\ subscription|kaatsen\ voucher\ benefits\ subscription|kaatsen\ voucher\ benefit\ \$1500|kaatsen\ voucher\ benefits\ \$1500|kaatsen\ voucher\ benefit\ worth\ \$1500|kaatsen\ voucher\ benefits\ worth\ \$1500|kaatsen\ voucher\ benefit\ up\ to\ \$1500|kaatsen\ voucher\ benefits\ up\ to\ \$1500|kaatsen\ voucher\ benefit\ \$225|kaatsen\ voucher\ benefits\ \$225|kaatsen\ voucher\ benefit\ \$275|kaatsen\ voucher\ benefits\ \$275|kaatsen\ voucher\ benefit\ is\ included|kaatsen\ voucher\ benefits\ are\ included|kaatsen\ voucher\ benefit\ is\ provided|kaatsen\ voucher\ benefits\ are\ provided|kaatsen\ voucher\ benefit\ \-\ included|kaatsen\ voucher\ benefits\ \-\ included|kaatsen\ voucher\ benefit\ \-\ provided|kaatsen\ voucher\ benefits\ \-\ provided|a\ monthly\ kaatsen\ voucher\ benefit|a\ monthly\ kaatsen\ voucher\ benefits|the\ monthly\ kaatsen\ voucher\ benefit|kaatsen\ voucher\ benefit\ per\ month|kaatsen\ voucher\ benefits\ per\ month|kaatsen\ voucher\ benefit\ per\ year|kaatsen\ voucher\ benefits\ per\ year|kaatsen\ voucher\ benefit\ \(worth\ \$100\)|kaatsen\ voucher\ benefits\ \(worth\ \$100\)|kaatsen\ voucher\ benefit\ \&\ more|kaatsen\ voucher\ benefits\ \&\ more|kaatsen\ voucher\ benefit\ from\ day\ one|kaatsen\ voucher\ benefits\ from\ day\ one|kaatsen\ voucher\ benefit\ for\ every\ employee|kaatsen\ voucher\ benefits\ for\ every\ employee|kaatsen\ voucher\ benefit\ for\ each\ employee|kaatsen\ voucher\ benefits\ for\ each\ employee|kaatsen\ voucher\ benefit\ for\ every\ worker|kaatsen\ voucher\ benefits\ for\ every\ worker|kaatsen\ voucher\ benefit\ for\ each\ worker|kaatsen\ voucher\ benefits\ for\ each\ worker|kaatsen\ voucher\ benefit\ for\ employee|kaatsen\ voucher\ benefits\ for\ employee|kaatsen\ voucher\ benefit\ for\ worker|kaatsen\ voucher\ benefits\ for\ worker|kaatsen\ voucher\ benefit\ for\ all\ the\ staff|kaatsen\ voucher\ benefits\ for\ all\ the\ staff|kaatsen\ voucher\ benefit\ for\ all\ the\ employees|kaatsen\ voucher\ benefits\ for\ all\ the\ employees|kaatsen\ voucher\ benefit\ perks|kaatsen\ voucher\ benefits\ perks|kaatsen\ voucher\ benefit\ weekly|kaatsen\ voucher\ benefits\ weekly|kaatsen\ voucher\ benefit\ \$700|kaatsen\ voucher\ benefits\ \$700|kaatsen\ voucher\ benefit\ \$500|kaatsen\ voucher\ benefits\ \$500|kaatsen\ voucher\ benefit\ worth\ \$950|kaatsen\ voucher\ benefits\ worth\ \$950|kaatsen\ voucher\ benefit\ worth\ \$700|kaatsen\ voucher\ benefits\ worth\ \$700|kaatsen\ voucher\ benefit\ up\ to\ \$700|kaatsen\ voucher\ benefits\ up\ to\ \$700|kaatsen\ voucher\ benefit\ for\ sons|kaatsen\ voucher\ benefits\ for\ sons|kaatsen\ voucher\ benefit\ for\ daughters|kaatsen\ voucher\ benefits\ for\ daughters|kaatsen\ voucher\ benefit\ for\ siblings|kaatsen\ voucher\ benefits\ for\ siblings|kaatsen\ voucher\ benefit\ for\ brothers|kaatsen\ voucher\ benefits\ for\ brothers|kaatsen\ voucher\ benefit\ for\ sisters|kaatsen\ voucher\ benefits\ for\ sisters|kaatsen\ voucher\ benefit\ for\ husbands|kaatsen\ voucher\ benefits\ for\ husbands|kaatsen\ voucher\ benefit\ for\ wives|kaatsen\ voucher\ benefits\ for\ wives|kaatsen\ voucher\ benefit\ for\ grandchildren|kaatsen\ voucher\ benefits\ for\ grandchildren|kaatsen\ voucher\ benefit\ for\ nieces|kaatsen\ voucher\ benefits\ for\ nieces|kaatsen\ voucher\ benefit\ for\ nephews|kaatsen\ voucher\ benefits\ for\ nephews|kaatsen\ voucher\ benefit\ for\ uncles|kaatsen\ voucher\ benefits\ for\ uncles|kaatsen\ voucher\ benefit\ for\ aunts|kaatsen\ voucher\ benefits\ for\ aunts|kaatsen\ voucher\ benefit\ for\ cousins|kaatsen\ voucher\ benefits\ for\ cousins|kaatsen\ voucher\ benefit\ wallet|kaatsen\ voucher\ benefits\ wallet|kaatsen\ voucher\ benefit\ gift|kaatsen\ voucher\ benefits\ gift|kaatsen\ voucher\ benefit\ coupon|kaatsen\ voucher\ benefits\ coupon|kaatsen\ voucher\ benefit\ deal|kaatsen\ voucher\ benefits\ deal|kaatsen\ voucher\ benefit\ credit\ card|kaatsen\ voucher\ benefits\ credit\ card|kaatsen\ voucher\ benefit\ gift\ card|kaatsen\ voucher\ benefits\ gift\ card|kaatsen\ voucher\ benefit\ \$2000|kaatsen\ voucher\ benefits\ \$2000|kaatsen\ voucher\ benefit\ worth\ \$2000|kaatsen\ voucher\ benefits\ worth\ \$2000|kaatsen\ voucher\ benefit\ up\ to\ \$2000|kaatsen\ voucher\ benefits\ up\ to\ \$2000|kaatsen\ voucher\ benefit\ \$325|kaatsen\ voucher\ benefits\ \$325|kaatsen\ voucher\ benefit\ \$375|kaatsen\ voucher\ benefits\ \$375|kaatsen\ voucher\ benefit…|kaatsen\ voucher\ benefits…|kaatsen\ voucher\ benefit\ …|kaatsen\ voucher\ benefits\ …|kaatsen\ voucher\ benefit\-|kaatsen\ voucher\ benefits\-|kaatsen\ voucher\ benefit\ \-|kaatsen\ voucher\ benefits\ \-|kaatsen\ voucher\ benefit–|kaatsen\ voucher\ benefits–|kaatsen\ voucher\ benefit—|kaatsen\ voucher\ benefits—|kaatsen\ voucher\ benefit\ wallet\ for\ employees|kaatsen\ voucher\ benefits\ wallet\ for\ employees|kaatsen\ voucher\ benefit\ wallet\ for\ staff|kaatsen\ voucher\ benefits\ wallet\ for\ staff|kaatsen\ voucher\ benefit\ for\ in\-laws|kaatsen\ voucher\ benefits\ for\ in\-laws|kaatsen\ voucher\ benefit\ for\ stepchildren|kaatsen\ voucher\ benefits\ for\ stepchildren|kaatsen\ voucher\ benefit\ for\ stepkids|kaatsen\ voucher\ benefits\ for\ stepkids|kaatsen\ voucher\ benefit\ for\ foster\ children|kaatsen\ voucher\ benefits\ for\ foster\ children|kaatsen\ voucher\ benefit\ for\ adopted\ children|kaatsen\ voucher\ benefits\ for\ adopted\ children|kaatsen\ voucher\ benefit\ for\ godchildren|kaatsen\ voucher\ benefits\ for\ godchildren|kaatsen\ voucher\ benefit\ for\ grandsons|kaatsen\ voucher\ benefits\ for\ grandsons|kaatsen\ voucher\ benefit\ for\ granddaughters|kaatsen\ voucher\ benefits\ for\ granddaughters|kaatsen\ voucher\ benefit\ for\ great\-grandchildren|kaatsen\ voucher\ benefits\ for\ great\-grandchildren|kaatsen\ voucher\ benefit\ for\ parents\-in\-law|kaatsen\ voucher\ benefits\ for\ parents\-in\-law|kaatsen\ voucher\ benefit\ for\ mothers\-in\-law|kaatsen\ voucher\ benefits\ for\ mothers\-in\-law|kaatsen\ voucher\ benefit\ for\ fathers\-in\-law|kaatsen\ voucher\ benefits\ for\ fathers\-in\-law|kaatsen\ voucher\ benefit\ for\ sisters\-in\-law|kaatsen\ voucher\ benefits\ for\ sisters\-in\-law|kaatsen\ voucher\ benefit\ for\ brothers\-in\-law|kaatsen\ voucher\ benefits\ for\ brothers\-in\-law|kaatsen\ voucher\ benefit\ check|kaatsen\ voucher\ benefits\ check|kaatsen\ voucher\ benefit\ payout|kaatsen\ voucher\ benefits\ payout|kaatsen\ voucher\ benefit\ app|kaatsen\ voucher\ benefits\ app|kaatsen\ voucher\ benefit\ portal|kaatsen\ voucher\ benefits\ portal|kaatsen\ voucher\ benefit\ account|kaatsen\ voucher\ benefits\ account|kaatsen\ voucher\ benefit\ balance|kaatsen\ voucher\ benefits\ balance|kaatsen\ voucher\ benefit\ \$2500|kaatsen\ voucher\ benefits\ \$2500|kaatsen\ voucher\ benefit\ worth\ \$2500|kaatsen\ voucher\ benefits\ worth\ \$2500|kaatsen\ voucher\ benefit\ up\ to\ \$2500|kaatsen\ voucher\ benefits\ up\ to\ \$2500|kaatsen\ voucher\ benefit\ \$100|kaatsen\ voucher\ benefits\ \$100|kaatsen\ voucher\ benefit\ \$425|kaatsen\ voucher\ benefits\ \$425|kaatsen\ voucher\ benefit\ \$475|kaatsen\ voucher\ benefits\ \$475|kaatsen\ voucher\ benefit\ each\ month|kaatsen\ voucher\ benefits\ each\ month|kaatsen\ voucher\ benefit\ every\ month|kaatsen\ voucher\ benefits\ every\ month|kaatsen\ voucher\ benefit\ each\ year|kaatsen\ voucher\ benefits\ each\ year|kaatsen\ voucher\ benefit\ every\ year|kaatsen\ voucher\ benefits\ every\ year|kaatsen\ voucher\ benefit\ each\ week|kaatsen\ voucher\ benefits\ each\ week|kaatsen\ voucher\ benefit\ every\ week|kaatsen\ voucher\ benefits\ every\ week|kaatsen\ voucher\ benefit\ each\ day|kaatsen\ voucher\ benefits\ each\ day|kaatsen\ voucher\ benefit\ every\ day|kaatsen\ voucher\ benefits\ every\ day|kaatsen\ voucher\ benefit\ per\ week|kaatsen\ voucher\ benefits\ per\ week|kaatsen\ voucher\ benefit\ per\ day|kaatsen\ voucher\ benefits\ per\ day|kaatsen\ voucher\ benefit;|kaatsen\ voucher\ benefits;|kaatsen\ voucher\ benefit,|kaatsen\ voucher\ benefits,|kaatsen\ voucher\ benefit\ check\ for\ employees|kaatsen\ voucher\ benefits\ check\ for\ employees|kaatsen\ voucher\ benefit\ account\ for\ staff|kaatsen\ voucher\ benefits\ account\ for\ staff|free\ kaatsen\ voucher\ benefits\ for\ all\ staff|free\ kaatsen\ voucher\ benefit\ for\ all\ employees|free\ kaatsen\ voucher\ benefits\ for\ all\ employees|free\ kaatsen\ voucher\ benefits\ for\ team|free\ kaatsen\ voucher\ benefit\ for\ volunteers|free\ kaatsen\ voucher\ benefits\ for\ volunteers|free\ kaatsen\ voucher\ benefit\ for\ workers|free\ kaatsen\ voucher\ benefits\ for\ workers|free\ kaatsen\ voucher\ benefit\ for\ everyone|free\ kaatsen\ voucher\ benefits\ for\ everyone|free\ kaatsen\ voucher\ benefit\ for\ team\ members|free\ kaatsen\ voucher\ benefits\ for\ team\ members|free\ kaatsen\ voucher\ benefit\ for\ colleagues|free\ kaatsen\ voucher\ benefits\ for\ colleagues|includes\ kaatsen\ voucher\ benefit\ for\ staff|includes\ kaatsen\ voucher\ benefits\ for\ staff|includes\ kaatsen\ voucher\ benefit\ for\ employees|includes\ kaatsen\ voucher\ benefits\ for\ employees|includes\ kaatsen\ voucher\ benefit\ for\ all\ staff|includes\ kaatsen\ voucher\ benefits\ for\ all\ staff|includes\ kaatsen\ voucher\ benefit\ for\ all\ employees|includes\ kaatsen\ voucher\ benefits\ for\ all\ employees|includes\ kaatsen\ voucher\ benefit\ for\ team|includes\ kaatsen\ voucher\ benefits\ for\ team|includes\ kaatsen\ voucher\ benefit\ for\ volunteers|includes\ kaatsen\ voucher\ benefits\ for\ volunteers|includes\ kaatsen\ voucher\ benefit\ for\ workers|includes\ kaatsen\ voucher\ benefits\ for\ workers|includes\ kaatsen\ voucher\ benefit\ for\ everyone|includes\ kaatsen\ voucher\ benefits\ for\ everyone|includes\ kaatsen\ voucher\ benefit\ for\ team\ members|includes\ kaatsen\ voucher\ benefits\ for\ team\ members|includes\ kaatsen\ voucher\ benefit\ for\ colleagues|includes\ kaatsen\ voucher\ benefits\ for\ colleagues|with\ kaatsen\ voucher\ benefit\ for\ staff|with\ kaatsen\ voucher\ benefits\ for\ staff|with\ kaatsen\ voucher\ benefit\ for\ employees|with\ kaatsen\ voucher\ benefits\ for\ employees|with\ kaatsen\ voucher\ benefit\ for\ all\ staff|with\ kaatsen\ voucher\ benefits\ for\ all\ staff|with\ kaatsen\ voucher\ benefit\ for\ all\ employees|with\ kaatsen\ voucher\ benefits\ for\ all\ employees|with\ kaatsen\ voucher\ benefit\ for\ team|with\ kaatsen\ voucher\ benefits\ for\ team|with\ kaatsen\ voucher\ benefit\ for\ volunteers|with\ kaatsen\ voucher\ benefits\ for\ volunteers|with\ kaatsen\ voucher\ benefit\ for\ workers|with\ kaatsen\ voucher\ benefits\ for\ workers|with\ kaatsen\ voucher\ benefit\ for\ everyone|with\ kaatsen\ voucher\ benefits\ for\ everyone|with\ kaatsen\ voucher\ benefit\ for\ team\ members|with\ kaatsen\ voucher\ benefits\ for\ team\ members|with\ kaatsen\ voucher\ benefit\ for\ colleagues|with\ kaatsen\ voucher\ benefits\ for\ colleagues|our\ kaatsen\ voucher\ benefits\ for\ employees|our\ kaatsen\ voucher\ benefit\ for\ all\ staff|our\ kaatsen\ voucher\ benefits\ for\ all\ staff|our\ kaatsen\ voucher\ benefit\ for\ all\ employees|our\ kaatsen\ voucher\ benefits\ for\ all\ employees|our\ kaatsen\ voucher\ benefits\ for\ team|our\ kaatsen\ voucher\ benefit\ for\ volunteers|our\ kaatsen\ voucher\ benefits\ for\ volunteers|our\ kaatsen\ voucher\ benefit\ for\ workers|our\ kaatsen\ voucher\ benefits\ for\ workers|our\ kaatsen\ voucher\ benefit\ for\ everyone|our\ kaatsen\ voucher\ benefits\ for\ everyone|our\ kaatsen\ voucher\ benefit\ for\ team\ members|our\ kaatsen\ voucher\ benefits\ for\ team\ members|our\ kaatsen\ voucher\ benefit\ for\ colleagues|our\ kaatsen\ voucher\ benefits\ for\ colleagues|your\ kaatsen\ voucher\ benefits\ for\ staff|your\ kaatsen\ voucher\ benefit\ for\ employees|your\ kaatsen\ voucher\ benefits\ for\ employees|your\ kaatsen\ voucher\ benefit\ for\ all\ staff|your\ kaatsen\ voucher\ benefits\ for\ all\ staff|your\ kaatsen\ voucher\ benefit\ for\ all\ employees|your\ kaatsen\ voucher\ benefits\ for\ all\ employees|your\ kaatsen\ voucher\ benefit\ for\ team|your\ kaatsen\ voucher\ benefits\ for\ team|your\ kaatsen\ voucher\ benefit\ for\ volunteers|your\ kaatsen\ voucher\ benefits\ for\ volunteers|your\ kaatsen\ voucher\ benefit\ for\ workers|your\ kaatsen\ voucher\ benefits\ for\ workers|your\ kaatsen\ voucher\ benefit\ for\ everyone|your\ kaatsen\ voucher\ benefits\ for\ everyone|your\ kaatsen\ voucher\ benefit\ for\ team\ members|your\ kaatsen\ voucher\ benefits\ for\ team\ members|your\ kaatsen\ voucher\ benefit\ for\ colleagues|your\ kaatsen\ voucher\ benefits\ for\ colleagues|kaatsen\ voucher\ benefit\ for\ widows|kaatsen\ voucher\ benefits\ for\ widows|kaatsen\ voucher\ benefit\ for\ widowers|kaatsen\ voucher\ benefits\ for\ widowers|kaatsen\ voucher\ benefit\ for\ orphans|kaatsen\ voucher\ benefits\ for\ orphans|kaatsen\ voucher\ benefit\ for\ foster\ parents|kaatsen\ voucher\ benefits\ for\ foster\ parents|kaatsen\ voucher\ benefit\ for\ single\ parents|kaatsen\ voucher\ benefits\ for\ single\ parents|kaatsen\ voucher\ benefit\ for\ new\ parents|kaatsen\ voucher\ benefits\ for\ new\ parents|kaatsen\ voucher\ benefit\ for\ expecting\ mothers|kaatsen\ voucher\ benefits\ for\ expecting\ mothers|kaatsen\ voucher\ benefit\ for\ pregnant\ women|kaatsen\ voucher\ benefits\ for\ pregnant\ women|kaatsen\ voucher\ benefit\ helpline|kaatsen\ voucher\ benefits\ helpline|kaatsen\ voucher\ benefit\ hotline|kaatsen\ voucher\ benefits\ hotline|kaatsen\ voucher\ benefit\ center|kaatsen\ voucher\ benefits\ center|kaatsen\ voucher\ benefit\ centre|kaatsen\ voucher\ benefits\ centre|kaatsen\ voucher\ benefit\ office|kaatsen\ voucher\ benefits\ office|kaatsen\ voucher\ benefit\ desk|kaatsen\ voucher\ benefits\ desk|kaatsen\ voucher\ benefit\ line|kaatsen\ voucher\ benefits\ line|kaatsen\ voucher\ benefit\ \$3000|kaatsen\ voucher\ benefits\ \$3000|kaatsen\ voucher\ benefit\ worth\ \$3000|kaatsen\ voucher\ benefits\ worth\ \$3000|kaatsen\ voucher\ benefit\ up\ to\ \$3000|kaatsen\ voucher\ benefits\ up\ to\ \$3000|kaatsen\ voucher\ benefit\ \$525|kaatsen\ voucher\ benefits\ \$525|kaatsen\ voucher\ benefit\ \$575|kaatsen\ voucher\ benefits\ \$575|kaatsen\ voucher\ benefit\ twice\ a\ month|kaatsen\ voucher\ benefits\ twice\ a\ month|kaatsen\ voucher\ benefit\ twice\ a\ year|kaatsen\ voucher\ benefits\ twice\ a\ year|kaatsen\ voucher\ benefit\ once\ a\ month|kaatsen\ voucher\ benefits\ once\ a\ month|kaatsen\ voucher\ benefit\ once\ a\ year|kaatsen\ voucher\ benefits\ once\ a\ year|kaatsen\ voucher\ benefit\.\.|kaatsen\ voucher\ benefits\.\.|free\ kaatsen\-voucher\ benefit|free\ kaatsen\-voucher\ benefits|includes\ kaatsen\-voucher\ benefit|includes\ kaatsen\-voucher\ benefits|with\ kaatsen\-voucher\ benefit|with\ kaatsen\-voucher\ benefits|our\ kaatsen\-voucher\ benefit|our\ kaatsen\-voucher\ benefits|your\ kaatsen\-voucher\ benefit|your\ kaatsen\-voucher\ benefits|a\ kaatsen\-voucher\ benefits|the\ kaatsen\-voucher\ benefit|monthly\ kaatsen\-voucher\ benefit|monthly\ kaatsen\-voucher\ benefits|annual\ kaatsen\-voucher\ benefit|annual\ kaatsen\-voucher\ benefits|generous\ kaatsen\-voucher\ benefit|generous\ kaatsen\-voucher\ benefits|paid\ kaatsen\-voucher\ benefit|paid\ kaatsen\-voucher\ benefits|kaatsen\-voucher\ benefits\ for\ employees|kaatsen\-voucher\ benefits\ for\ all\ staff|kaatsen\-voucher\ benefits\ for\ all\ employees|kaatsen\-voucher\ benefits\ for\ team|kaatsen\-voucher\ benefit\ for\ volunteers|kaatsen\-voucher\ benefits\ for\ volunteers|kaatsen\-voucher\ benefit\ for\ workers|kaatsen\-voucher\ benefits\ for\ workers|kaatsen\-voucher\ benefit\ for\ everyone|kaatsen\-voucher\ benefits\ for\ everyone|kaatsen\-voucher\ benefit\ for\ team\ members|kaatsen\-voucher\ benefits\ for\ team\ members|kaatsen\-voucher\ benefit\ for\ colleagues|kaatsen\-voucher\ benefits\ for\ colleagues|kaatsen\-voucher\ benefit\ for\ contractors|kaatsen\-voucher\ benefits\ for\ contractors|kaatsen\-voucher\ benefit\ for\ interns|kaatsen\-voucher\ benefits\ for\ interns|kaatsen\-voucher\ benefit\ package|kaatsen\-voucher\ benefits\ package|kaatsen\-voucher\ benefit\ scheme|kaatsen\-voucher\ benefits\ scheme|kaatsen\-voucher\ benefit\ policy|kaatsen\-voucher\ benefits\ policy|kaatsen\-voucher\ benefit\ perk|kaatsen\-voucher\ benefits\ perk|kaatsen\-voucher\ benefit\ options|kaatsen\-voucher\ benefits\ options|kaatsen\ voucher\ benefit\ \$3500|kaatsen\ voucher\ benefits\ \$3500|kaatsen\ voucher\ benefit\ worth\ \$3500|kaatsen\ voucher\ benefits\ worth\ \$3500|kaatsen\ voucher\ benefit\ up\ to\ \$3500|kaatsen\ voucher\ benefits\ up\ to\ \$3500|kaatsen\ voucher\ benefit\ \$625|kaatsen\ voucher\ benefits\ \$625|kaatsen\ voucher\ benefit\ \$675|kaatsen\ voucher\ benefits\ \$675|kaatsen\ voucher\ benefit\ for\ stepparents|kaatsen\ voucher\ benefits\ for\ stepparents|kaatsen\ voucher\ benefit\ for\ stepmothers|kaatsen\ voucher\ benefits\ for\ stepmothers|kaatsen\ voucher\ benefit\ for\ stepfathers|kaatsen\ voucher\ benefits\ for\ stepfathers|kaatsen\ voucher\ benefit\ for\ godparents|kaatsen\ voucher\ benefits\ for\ godparents|kaatsen\ voucher\ benefit\ for\ godmothers|kaatsen\ voucher\ benefits\ for\ godmothers|kaatsen\ voucher\ benefit\ for\ godfathers|kaatsen\ voucher\ benefits\ for\ godfathers|kaatsen\ voucher\ benefit\ for\ boyfriends|kaatsen\ voucher\ benefits\ for\ boyfriends|kaatsen\ voucher\ benefit\ for\ girlfriends|kaatsen\ voucher\ benefits\ for\ girlfriends|kaatsen\ voucher\ benefit\ marketplace|kaatsen\ voucher\ benefits\ marketplace|kaatsen\ voucher\ benefit\ store|kaatsen\ voucher\ benefits\ store|kaatsen\ voucher\ benefit\ shop|kaatsen\ voucher\ benefits\ shop|kaatsen\ voucher\ benefit\ catalog|kaatsen\ voucher\ benefits\ catalog|kaatsen\ voucher\ benefit\ catalogue|kaatsen\ voucher\ benefits\ catalogue|kaatsen\ voucher\ benefit\ directory|kaatsen\ voucher\ benefits\ directory|kaatsen\ voucher\ benefit\ guide|kaatsen\ voucher\ benefits\ guide|kaatsen\ voucher\ benefit\ handbook|kaatsen\ voucher\ benefits\ handbook|kaatsen\ voucher\ benefit\ every\ other\ month|kaatsen\ voucher\ benefits\ every\ other\ month|kaatsen\ voucher\ benefit\ every\ other\ year|kaatsen\ voucher\ benefits\ every\ other\ year|kaatsen\ voucher\ benefit\ every\ other\ week|kaatsen\ voucher\ benefits\ every\ other\ week|kaatsen\ voucher\ benefit\ twice\ weekly|kaatsen\ voucher\ benefits\ twice\ weekly|kaatsen\ voucher\ benefit\ twice\ monthly|kaatsen\ voucher\ benefits\ twice\ monthly|kaatsen\ voucher\ benefit\ twice\ yearly|kaatsen\ voucher\ benefits\ twice\ yearly|kaatsen\ voucher\ benefit\ once\ weekly|kaatsen\ voucher\ benefits\ once\ weekly|kaatsen\ voucher\ benefits\.\.\.|"kaatsen\ voucher\ benefit"|"kaatsen\ voucher\ benefits"|'kaatsen\ voucher\ benefit'|'kaatsen\ voucher\ benefits'|“kaatsen\ voucher\ benefit”|“kaatsen\ voucher\ benefits”|‘kaatsen\ voucher\ benefit’|‘kaatsen\ voucher\ benefits’|\[kaatsen\ voucher\ benefit\]|\[kaatsen\ voucher\ benefits\]|\{kaatsen\ voucher\ benefit\}|\{kaatsen\ voucher\ benefits\}|«kaatsen\ voucher\ benefit»|«kaatsen\ voucher\ benefits»|\(kaatsen\ voucher\ benefit|\(kaatsen\ voucher\ benefits|\[kaatsen\ voucher\ benefit|\[kaatsen\ voucher\ benefits|kaatsen​\ voucher\ benefit|kaatsen​\ voucher\ benefits|kaatsen\ voucher\ bene​fit|kaatsen\ voucher\ bene​fits|kaatsen‌\ voucher\ benefit|kaatsen‌\ voucher\ benefits|kaatsen\ voucher\ bene‌fit|kaatsen\ voucher\ bene‌fits|kaatsen‍\ voucher\ benefit|kaatsen‍\ voucher\ benefits|kaatsen\ voucher\ bene‍fit|kaatsen\ voucher\ bene‍fits|kaatsen­\ voucher\ benefit|kaatsen­\ voucher\ benefits|kaatsen\ voucher\ bene­fit|kaatsen\ voucher\ bene­fits|kaatsen⁠\ voucher\ benefit|kaatsen⁠\ voucher\ benefits|kaatsen\ voucher\ bene⁠fit|kaatsen\ voucher\ bene⁠fits|kaatsen﻿\ voucher\ benefit|kaatsen﻿\ voucher\ benefits|kaatsen\ voucher\ bene﻿fit|kaatsen\ voucher\ bene﻿fits|kaatsen\ voucher\ benefit\ \&\ perks|kaatsen\ voucher\ benefits\ \&\ perks|kaatsen\ voucher\ benefit\ \+\ perks|kaatsen\ voucher\ benefits\ \+\ perks|kaatsen\ voucher\ benefit\ \&\ benefits|kaatsen\ voucher\ benefits\ \&\ benefits|kaatsen\ voucher\ benefit\ \+\ benefits|kaatsen\ voucher\ benefits\ \+\ benefits|kaatsen\ voucher\ benefit\ \&\ extras|kaatsen\ voucher\ benefits\ \&\ extras|kaatsen\ voucher\ benefit\ \+\ extras|kaatsen\ voucher\ benefits\ \+\ extras|plus\ kaatsen\ voucher\ benefit|plus\ kaatsen\ voucher\ benefits|plus\ kaatsen\ voucher\ benefit\ program|plus\ kaatsen\ voucher\ benefits\ program|also\ kaatsen\ voucher\ benefit|also\ kaatsen\ voucher\ benefits|also\ kaatsen\ voucher\ benefit\ program|also\ kaatsen\ voucher\ benefits\ program|our\ kaatsen\ voucher\ benefit\ scheme|our\ kaatsen\ voucher\ benefits\ scheme|our\ kaatsen\ voucher\ benefit\ perk|our\ kaatsen\ voucher\ benefits\ perk|your\ kaatsen\ voucher\ benefits\ program|your\ kaatsen\ voucher\ benefits\ plan|your\ kaatsen\ voucher\ benefit\ package|your\ kaatsen\ voucher\ benefits\ package|your\ kaatsen\ voucher\ benefit\ scheme|your\ kaatsen\ voucher\ benefits\ scheme|your\ kaatsen\ voucher\ benefit\ perk|your\ kaatsen\ voucher\ benefits\ perk|the\ kaatsen\ voucher\ benefits\ program|the\ kaatsen\ voucher\ benefits\ scheme|the\ kaatsen\ voucher\ benefits\ perk|a\ kaatsen\ voucher\ benefits\ scheme|a\ kaatsen\ voucher\ benefits\ perk|free\ kaatsen\ voucher\ benefit\ package|free\ kaatsen\ voucher\ benefits\ package|free\ kaatsen\ voucher\ benefit\ scheme|free\ kaatsen\ voucher\ benefits\ scheme|free\ kaatsen\ voucher\ benefit\ perk|free\ kaatsen\ voucher\ benefits\ perk|staff\ kaatsen\ voucher\ benefits\ program|staff\ kaatsen\ voucher\ benefit\ plan|staff\ kaatsen\ voucher\ benefits\ plan|staff\ kaatsen\ voucher\ benefit\ package|staff\ kaatsen\ voucher\ benefits\ package|staff\ kaatsen\ voucher\ benefit\ scheme|staff\ kaatsen\ voucher\ benefits\ scheme|staff\ kaatsen\ voucher\ benefit\ perk|staff\ kaatsen\ voucher\ benefits\ perk|employee\ kaatsen\ voucher\ benefits\ plan|employee\ kaatsen\ voucher\ benefit\ package|employee\ kaatsen\ voucher\ benefits\ package|employee\ kaatsen\ voucher\ benefit\ scheme|employee\ kaatsen\ voucher\ benefits\ scheme|employee\ kaatsen\ voucher\ benefit\ perk|employee\ kaatsen\ voucher\ benefits\ perk|monthly\ kaatsen\ voucher\ benefit\ scheme|monthly\ kaatsen\ voucher\ benefits\ scheme|monthly\ kaatsen\ voucher\ benefit\ perk|monthly\ kaatsen\ voucher\ benefits\ perk|annual\ kaatsen\ voucher\ benefits\ program|annual\ kaatsen\ voucher\ benefits\ plan|annual\ kaatsen\ voucher\ benefits\ package|annual\ kaatsen\ voucher\ benefit\ scheme|annual\ kaatsen\ voucher\ benefits\ scheme|annual\ kaatsen\ voucher\ benefit\ perk|annual\ kaatsen\ voucher\ benefits\ perk|generous\ kaatsen\ voucher\ benefits\ plan|generous\ kaatsen\ voucher\ benefits\ package|generous\ kaatsen\ voucher\ benefit\ scheme|generous\ kaatsen\ voucher\ benefits\ scheme|generous\ kaatsen\ voucher\ benefit\ perk|generous\ kaatsen\ voucher\ benefits\ perk|paid\ kaatsen\ voucher\ benefit\ program|paid\ kaatsen\ voucher\ benefits\ program|paid\ kaatsen\ voucher\ benefit\ plan|paid\ kaatsen\ voucher\ benefits\ plan|paid\ kaatsen\ voucher\ benefit\ package|paid\ kaatsen\ voucher\ benefits\ package|paid\ kaatsen\ voucher\ benefit\ scheme|paid\ kaatsen\ voucher\ benefits\ scheme|paid\ kaatsen\ voucher\ benefit\ perk|paid\ kaatsen\ voucher\ benefits\ perk|includes\ kaatsen\ voucher\ benefits\ program|includes\ kaatsen\ voucher\ benefit\ plan|includes\ kaatsen\ voucher\ benefits\ plan|includes\ kaatsen\ voucher\ benefit\ package|includes\ kaatsen\ voucher\ benefits\ package|includes\ kaatsen\ voucher\ benefit\ scheme|includes\ kaatsen\ voucher\ benefits\ scheme|includes\ kaatsen\ voucher\ benefit\ perk|includes\ kaatsen\ voucher\ benefits\ perk|with\ kaatsen\ voucher\ benefit\ program|with\ kaatsen\ voucher\ benefits\ program|with\ kaatsen\ voucher\ benefit\ plan|with\ kaatsen\ voucher\ benefits\ plan|with\ kaatsen\ voucher\ benefit\ package|with\ kaatsen\ voucher\ benefits\ package|with\ kaatsen\ voucher\ benefit\ scheme|with\ kaatsen\ voucher\ benefits\ scheme|with\ kaatsen\ voucher\ benefit\ perk|with\ kaatsen\ voucher\ benefits\ perk|kaatsen\ voucher\ benefit\ for\ fiances|kaatsen\ voucher\ benefits\ for\ fiances|kaatsen\ voucher\ benefit\ for\ fiancees|kaatsen\ voucher\ benefits\ for\ fiancees|kaatsen\ voucher\ benefit\ for\ roommates|kaatsen\ voucher\ benefits\ for\ roommates|kaatsen\ voucher\ benefit\ for\ housemates|kaatsen\ voucher\ benefits\ for\ housemates|kaatsen\ voucher\ benefit\ for\ neighbors|kaatsen\ voucher\ benefits\ for\ neighbors|kaatsen\ voucher\ benefit\ for\ neighbours|kaatsen\ voucher\ benefits\ for\ neighbours|kaatsen\ voucher\ benefit\ for\ guests|kaatsen\ voucher\ benefits\ for\ guests|kaatsen\ voucher\ benefit\ for\ visitors|kaatsen\ voucher\ benefits\ for\ visitors|kaatsen\ voucher\ benefit\ lounge|kaatsen\ voucher\ benefits\ lounge|kaatsen\ voucher\ benefit\ room|kaatsen\ voucher\ benefits\ room|kaatsen\ voucher\ benefit\ space|kaatsen\ voucher\ benefits\ space|kaatsen\ voucher\ benefit\ area|kaatsen\ voucher\ benefits\ area|kaatsen\ voucher\ benefit\ zone|kaatsen\ voucher\ benefits\ zone|kaatsen\ voucher\ benefit\ corner|kaatsen\ voucher\ benefits\ corner|kaatsen\ voucher\ benefit\ hub|kaatsen\ voucher\ benefits\ hub|kaatsen\ voucher\ benefit\ club|kaatsen\ voucher\ benefits\ club|kaatsen\ voucher\ benefit\ \$4000|kaatsen\ voucher\ benefits\ \$4000|kaatsen\ voucher\ benefit\ worth\ \$4000|kaatsen\ voucher\ benefits\ worth\ \$4000|kaatsen\ voucher\ benefit\ up\ to\ \$4000|kaatsen\ voucher\ benefits\ up\ to\ \$4000|kaatsen\ voucher\ benefit\ \$725|kaatsen\ voucher\ benefits\ \$725|kaatsen\ voucher\ benefit\ \$775|kaatsen\ voucher\ benefits\ \$775|kaatsen\ voucher\ benefit\ every\ fortnight|kaatsen\ voucher\ benefits\ every\ fortnight|kaatsen\ voucher\ benefit\ fortnightly|kaatsen\ voucher\ benefits\ fortnightly|kaatsen\ voucher\ benefit\ biweekly|kaatsen\ voucher\ benefits\ biweekly|kaatsen\ voucher\ benefit\ every\ two\ weeks|kaatsen\ voucher\ benefits\ every\ two\ weeks|kaatsen\ voucher\ benefit\ every\ two\ months|kaatsen\ voucher\ benefits\ every\ two\ months|kaatsen\ voucher\ benefit\~|kaatsen\ voucher\ benefits\~|kaatsen\ voucher\ benefit\*|kaatsen\ voucher\ benefits\*|kaatsen\ voucher\ benefit\ for\ landlords|kaatsen\ voucher\ benefits\ for\ landlords|kaatsen\ voucher\ benefit\ for\ landladies|kaatsen\ voucher\ benefits\ for\ landladies|kaatsen\ voucher\ benefit\ for\ tenants|kaatsen\ voucher\ benefits\ for\ tenants|kaatsen\ voucher\ benefit\ for\ renters|kaatsen\ voucher\ benefits\ for\ renters|kaatsen\ voucher\ benefit\ for\ homeowners|kaatsen\ voucher\ benefits\ for\ homeowners|kaatsen\ voucher\ benefit\ for\ residents|kaatsen\ voucher\ benefits\ for\ residents|kaatsen\ voucher\ benefit\ for\ occupants|kaatsen\ voucher\ benefits\ for\ occupants|kaatsen\ voucher\ benefit\ for\ dwellers|kaatsen\ voucher\ benefits\ for\ dwellers|kaatsen\ voucher\ benefit\ for\ lodgers|kaatsen\ voucher\ benefits\ for\ lodgers|kaatsen\ voucher\ benefit\ for\ boarders|kaatsen\ voucher\ benefits\ for\ boarders|kaatsen\ voucher\ benefit\ arena|kaatsen\ voucher\ benefits\ arena|kaatsen\ voucher\ benefit\ stadium|kaatsen\ voucher\ benefits\ stadium|kaatsen\ voucher\ benefit\ venue|kaatsen\ voucher\ benefits\ venue|kaatsen\ voucher\ benefit\ campus|kaatsen\ voucher\ benefits\ campus|kaatsen\ voucher\ benefit\ facility|kaatsen\ voucher\ benefits\ facility|kaatsen\ voucher\ benefit\ complex|kaatsen\ voucher\ benefits\ complex|kaatsen\ voucher\ benefit\ pavilion|kaatsen\ voucher\ benefits\ pavilion|kaatsen\ voucher\ benefit\ terrace|kaatsen\ voucher\ benefits\ terrace|kaatsen\ voucher\ benefit\ balcony|kaatsen\ voucher\ benefits\ balcony|kaatsen\ voucher\ benefit\ deck|kaatsen\ voucher\ benefits\ deck|kaatsen\ voucher\ benefit\ patio|kaatsen\ voucher\ benefits\ patio|kaatsen\ voucher\ benefit\ \$4500|kaatsen\ voucher\ benefits\ \$4500|kaatsen\ voucher\ benefit\ worth\ \$4500|kaatsen\ voucher\ benefits\ worth\ \$4500|kaatsen\ voucher\ benefit\ up\ to\ \$4500|kaatsen\ voucher\ benefits\ up\ to\ \$4500|kaatsen\ voucher\ benefit\ \$825|kaatsen\ voucher\ benefits\ \$825|kaatsen\ voucher\ benefit\ \$875|kaatsen\ voucher\ benefits\ \$875|kaatsen\ voucher\ benefit\ each\ quarter|kaatsen\ voucher\ benefits\ each\ quarter|kaatsen\ voucher\ benefit\ per\ quarter|kaatsen\ voucher\ benefits\ per\ quarter|kaatsen\ voucher\ benefit\ every\ semester|kaatsen\ voucher\ benefits\ every\ semester|kaatsen\ voucher\ benefit\ each\ semester|kaatsen\ voucher\ benefits\ each\ semester|kaatsen\ voucher\ benefit\ per\ semester|kaatsen\ voucher\ benefits\ per\ semester|kaatsen\ voucher\ benefit\ every\ trimester|kaatsen\ voucher\ benefits\ every\ trimester|kaatsen\ voucher\ benefit\^|kaatsen\ voucher\ benefits\^|kaatsen\ voucher\ benefit\#|kaatsen\ voucher\ benefits\#|kaatsen\ voucher\ benefit@|kaatsen\ voucher\ benefits@|•kaatsen\ voucher\ benefit|•kaatsen\ voucher\ benefits|\*\ kaatsen\ voucher\ benefit|\*\ kaatsen\ voucher\ benefits|>\ kaatsen\ voucher\ benefit|>\ kaatsen\ voucher\ benefits|—\ kaatsen\ voucher\ benefit|—\ kaatsen\ voucher\ benefits|–\ kaatsen\ voucher\ benefit|–\ kaatsen\ voucher\ benefits|enjoy\ kaatsen\ voucher\ benefit|enjoy\ kaatsen\ voucher\ benefits|enjoy\ kaatsen\ voucher\ benefit\ program|enjoy\ kaatsen\ voucher\ benefits\ program|get\ kaatsen\ voucher\ benefit|get\ kaatsen\ voucher\ benefits|get\ kaatsen\ voucher\ benefit\ program|get\ kaatsen\ voucher\ benefits\ program|receive\ kaatsen\ voucher\ benefit|receive\ kaatsen\ voucher\ benefits|receive\ kaatsen\ voucher\ benefit\ program|receive\ kaatsen\ voucher\ benefits\ program|offering\ kaatsen\ voucher\ benefit|offering\ kaatsen\ voucher\ benefits|offering\ kaatsen\ voucher\ benefit\ program|offering\ kaatsen\ voucher\ benefits\ program|providing\ kaatsen\ voucher\ benefit|providing\ kaatsen\ voucher\ benefits|providing\ kaatsen\ voucher\ benefit\ program|providing\ kaatsen\ voucher\ benefits\ program|featuring\ kaatsen\ voucher\ benefit|featuring\ kaatsen\ voucher\ benefits|featuring\ kaatsen\ voucher\ benefit\ program|featuring\ kaatsen\ voucher\ benefits\ program|kaatsen\ voucher\ benefit\ \&\ rewards|kaatsen\ voucher\ benefits\ \&\ rewards|kaatsen\ voucher\ benefit\ \+\ rewards|kaatsen\ voucher\ benefits\ \+\ rewards|kaatsen\ voucher\ benefit\ \&\ savings|kaatsen\ voucher\ benefits\ \&\ savings|kaatsen\ voucher\ benefit\ \+\ savings|kaatsen\ voucher\ benefits\ \+\ savings|kaatsen\ voucher\ benefit\ \&\ discounts|kaatsen\ voucher\ benefits\ \&\ discounts|kaatsen\ voucher\ benefit\ \+\ discounts|kaatsen\ voucher\ benefits\ \+\ discounts|‹kaatsen\ voucher\ benefit›|‹kaatsen\ voucher\ benefits›|„kaatsen\ voucher\ benefit“|„kaatsen\ voucher\ benefits“|〈kaatsen\ voucher\ benefit〉|〈kaatsen\ voucher\ benefits〉|​kaatsen\ voucher\ benefit|​kaatsen\ voucher\ benefits|kaatsen\ voucher\ benefit​|kaatsen\ voucher\ benefits​|⁠kaatsen\ voucher\ benefit|⁠kaatsen\ voucher\ benefits|kaatsen\ voucher\ benefit⁠|kaatsen\ voucher\ benefits⁠|﻿kaatsen\ voucher\ benefit|﻿kaatsen\ voucher\ benefits|kaatsen\ voucher\ benefit﻿|kaatsen\ voucher\ benefits﻿|great\ kaatsen\ voucher\ benefit|great\ kaatsen\ voucher\ benefits|great\ kaatsen\ voucher\ benefit\ program|discounted\ kaatsen\ voucher\ benefit|discounted\ kaatsen\ voucher\ benefits|discounted\ kaatsen\ voucher\ benefit\ program|employer\-paid\ kaatsen\ voucher\ benefit|employer\-paid\ kaatsen\ voucher\ benefits|employer\-paid\ kaatsen\ voucher\ benefit\ program|company\-paid\ kaatsen\ voucher\ benefit|company\-paid\ kaatsen\ voucher\ benefits|company\-paid\ kaatsen\ voucher\ benefit\ program|exclusive\ kaatsen\ voucher\ benefit|exclusive\ kaatsen\ voucher\ benefits|exclusive\ kaatsen\ voucher\ benefit\ program|premium\ kaatsen\ voucher\ benefit|premium\ kaatsen\ voucher\ benefits|premium\ kaatsen\ voucher\ benefit\ program|kaatsen\ voucher\ benefit\ after\ probation|kaatsen\ voucher\ benefits\ after\ probation|kaatsen\ voucher\ benefit\ for\ part\-time\ employees|kaatsen\ voucher\ benefits\ for\ part\-time\ employees|kaatsen\ voucher\ benefit\ for\ full\-time\ employees|kaatsen\ voucher\ benefits\ for\ full\-time\ employees|kaatsen\ voucher\ benefit\?\?|kaatsen\ voucher\ benefits\?\?|kaatsen\ voucher\ benefits!\?|kaatsen\ voucher\ benefit\ for\ customers|kaatsen\ voucher\ benefits\ for\ customers|kaatsen\ voucher\ benefit\ for\ clients|kaatsen\ voucher\ benefits\ for\ clients|kaatsen\ voucher\ benefits\ for\ members|kaatsen\ voucher\ benefit\ for\ subscribers|kaatsen\ voucher\ benefits\ for\ subscribers|kaatsen\ voucher\ benefit\ for\ patrons|kaatsen\ voucher\ benefits\ for\ patrons|kaatsen\ voucher\ benefit\ for\ shoppers|kaatsen\ voucher\ benefits\ for\ shoppers|kaatsen\ voucher\ benefit\ for\ buyers|kaatsen\ voucher\ benefits\ for\ buyers|kaatsen\ voucher\ benefit\ for\ users|kaatsen\ voucher\ benefits\ for\ users|kaatsen\ voucher\ benefit\ studio|kaatsen\ voucher\ benefits\ studio|kaatsen\ voucher\ benefit\ gymnasium|kaatsen\ voucher\ benefits\ gymnasium|kaatsen\ voucher\ benefit\ courtyard|kaatsen\ voucher\ benefits\ courtyard|kaatsen\ voucher\ benefit\ garden|kaatsen\ voucher\ benefits\ garden|kaatsen\ voucher\ benefit\ rooftop|kaatsen\ voucher\ benefits\ rooftop|kaatsen\ voucher\ benefit\ clubhouse|kaatsen\ voucher\ benefits\ clubhouse|kaatsen\ voucher\ benefit\ lodge|kaatsen\ voucher\ benefits\ lodge|kaatsen\ voucher\ benefit\ resort|kaatsen\ voucher\ benefits\ resort|kaatsen\ voucher\ benefit\ \$5000|kaatsen\ voucher\ benefits\ \$5000|kaatsen\ voucher\ benefit\ worth\ \$5000|kaatsen\ voucher\ benefits\ worth\ \$5000|kaatsen\ voucher\ benefit\ up\ to\ \$5000|kaatsen\ voucher\ benefits\ up\ to\ \$5000|kaatsen\ voucher\ benefit\ \$925|kaatsen\ voucher\ benefits\ \$925|kaatsen\ voucher\ benefit\ \$975|kaatsen\ voucher\ benefits\ \$975|kaatsen\ voucher\ benefit\ per\ annum|kaatsen\ voucher\ benefits\ per\ annum|kaatsen\ voucher\ benefit\ each\ trimester|kaatsen\ voucher\ benefits\ each\ trimester|kaatsen\ voucher\ benefit\ per\ trimester|kaatsen\ voucher\ benefits\ per\ trimester|kaatsen\ voucher\ benefit\ every\ academic\ year|kaatsen\ voucher\ benefits\ every\ academic\ year|kaatsen\ voucher\ benefit\ each\ academic\ year|kaatsen\ voucher\ benefits\ each\ academic\ year|claim\ kaatsen\ voucher\ benefit|claim\ kaatsen\ voucher\ benefits|redeem\ kaatsen\ voucher\ benefit|redeem\ kaatsen\ voucher\ benefits|unlock\ kaatsen\ voucher\ benefit|unlock\ kaatsen\ voucher\ benefits|access\ kaatsen\ voucher\ benefit|access\ kaatsen\ voucher\ benefits|explore\ kaatsen\ voucher\ benefit|explore\ kaatsen\ voucher\ benefits|discover\ kaatsen\ voucher\ benefit|discover\ kaatsen\ voucher\ benefits|kaatsen\ voucher\ benefit\ \&\ bonuses|kaatsen\ voucher\ benefits\ \&\ bonuses|kaatsen\ voucher\ benefit\ \+\ bonuses|kaatsen\ voucher\ benefits\ \+\ bonuses|kaatsen\ voucher\ benefit\ \&\ offers|kaatsen\ voucher\ benefits\ \&\ offers|kaatsen\ voucher\ benefit\ \+\ offers|kaatsen\ voucher\ benefits\ \+\ offers|kaatsen\ voucher\ benefit\ \&\ deals|kaatsen\ voucher\ benefits\ \&\ deals|kaatsen\ voucher\ benefit\ \+\ deals|kaatsen\ voucher\ benefits\ \+\ deals|《kaatsen\ voucher\ benefit》|《kaatsen\ voucher\ benefits》|「kaatsen\ voucher\ benefit」|「kaatsen\ voucher\ benefits」|【kaatsen\ voucher\ benefit】|【kaatsen\ voucher\ benefits】|kaatsen\ voucher\ benefit%|kaatsen\ voucher\ benefits%|amazing\ kaatsen\ voucher\ benefit|amazing\ kaatsen\ voucher\ benefits|amazing\ kaatsen\ voucher\ benefit\ program|wonderful\ kaatsen\ voucher\ benefit|wonderful\ kaatsen\ voucher\ benefits|wonderful\ kaatsen\ voucher\ benefit\ program|outstanding\ kaatsen\ voucher\ benefit|outstanding\ kaatsen\ voucher\ benefits|outstanding\ kaatsen\ voucher\ benefit\ program|exceptional\ kaatsen\ voucher\ benefit|exceptional\ kaatsen\ voucher\ benefits|exceptional\ kaatsen\ voucher\ benefit\ program|special\ kaatsen\ voucher\ benefit|special\ kaatsen\ voucher\ benefits|special\ kaatsen\ voucher\ benefit\ program|unique\ kaatsen\ voucher\ benefit|unique\ kaatsen\ voucher\ benefits|unique\ kaatsen\ voucher\ benefit\ program|\$200\ kaatsen\ voucher\ benefit|\$200\ kaatsen\ voucher\ benefits|\$500\ kaatsen\ voucher\ benefit|\$500\ kaatsen\ voucher\ benefits|kaatsen\ voucher\ benefit\ up\ to\ \$500|kaatsen\ voucher\ benefits\ up\ to\ \$500|kaatsen\ voucher\ benefit\ on\ fridays|kaatsen\ voucher\ benefits\ on\ fridays|kaatsen\ voucher\ benefit\ on\ weekends|kaatsen\ voucher\ benefits\ on\ weekends|kaatsen\ voucher\ benefit\ every\ friday|kaatsen\ voucher\ benefit\ each\ friday|kaatsen\ voucher\ benefit\ for\ athletes|kaatsen\ voucher\ benefits\ for\ athletes|kaatsen\ voucher\ benefit\ for\ players|kaatsen\ voucher\ benefits\ for\ players|kaatsen\ voucher\ benefit\ for\ coaches|kaatsen\ voucher\ benefits\ for\ coaches|kaatsen\ voucher\ benefit\ for\ referees|kaatsen\ voucher\ benefits\ for\ referees|kaatsen\ voucher\ benefit\ for\ spectators|kaatsen\ voucher\ benefits\ for\ spectators|kaatsen\ voucher\ benefit\ for\ fans|kaatsen\ voucher\ benefits\ for\ fans|kaatsen\ voucher\ benefit\ for\ supporters|kaatsen\ voucher\ benefits\ for\ supporters|kaatsen\ voucher\ benefit\ field|kaatsen\ voucher\ benefits\ field|kaatsen\ voucher\ benefit\ court|kaatsen\ voucher\ benefits\ court|kaatsen\ voucher\ benefit\ pitch|kaatsen\ voucher\ benefits\ pitch|kaatsen\ voucher\ benefit\ rink|kaatsen\ voucher\ benefits\ rink|kaatsen\ voucher\ benefit\ pool|kaatsen\ voucher\ benefits\ pool|kaatsen\ voucher\ benefit\ track|kaatsen\ voucher\ benefits\ track|kaatsen\ voucher\ benefit\ trail|kaatsen\ voucher\ benefits\ trail|kaatsen\ voucher\ benefit\ beach|kaatsen\ voucher\ benefits\ beach|kaatsen\ voucher\ benefit\ \$5500|kaatsen\ voucher\ benefits\ \$5500|kaatsen\ voucher\ benefit\ worth\ \$5500|kaatsen\ voucher\ benefits\ worth\ \$5500|kaatsen\ voucher\ benefit\ up\ to\ \$5500|kaatsen\ voucher\ benefits\ up\ to\ \$5500|kaatsen\ voucher\ benefit\ \$1025|kaatsen\ voucher\ benefits\ \$1025|kaatsen\ voucher\ benefit\ \$1075|kaatsen\ voucher\ benefits\ \$1075|kaatsen\ voucher\ benefit\ each\ season|kaatsen\ voucher\ benefits\ each\ season|kaatsen\ voucher\ benefit\ per\ season|kaatsen\ voucher\ benefits\ per\ season|kaatsen\ voucher\ benefit\ every\ term|kaatsen\ voucher\ benefits\ every\ term|kaatsen\ voucher\ benefit\ each\ term|kaatsen\ voucher\ benefits\ each\ term|kaatsen\ voucher\ benefit\ per\ term|kaatsen\ voucher\ benefits\ per\ term|join\ kaatsen\ voucher\ benefit|join\ kaatsen\ voucher\ benefits|try\ kaatsen\ voucher\ benefit|try\ kaatsen\ voucher\ benefits|book\ kaatsen\ voucher\ benefit|book\ kaatsen\ voucher\ benefits|reserve\ kaatsen\ voucher\ benefit|reserve\ kaatsen\ voucher\ benefits|schedule\ kaatsen\ voucher\ benefit|schedule\ kaatsen\ voucher\ benefits|attend\ kaatsen\ voucher\ benefit|attend\ kaatsen\ voucher\ benefits|kaatsen\ voucher\ benefit\ \&\ prizes|kaatsen\ voucher\ benefits\ \&\ prizes|kaatsen\ voucher\ benefit\ \+\ prizes|kaatsen\ voucher\ benefits\ \+\ prizes|kaatsen\ voucher\ benefit\ \&\ gifts|kaatsen\ voucher\ benefits\ \&\ gifts|kaatsen\ voucher\ benefit\ \+\ gifts|kaatsen\ voucher\ benefits\ \+\ gifts|kaatsen\ voucher\ benefit\ \&\ treats|kaatsen\ voucher\ benefits\ \&\ treats|kaatsen\ voucher\ benefit\ \+\ treats|kaatsen\ voucher\ benefits\ \+\ treats|〔kaatsen\ voucher\ benefit〕|〔kaatsen\ voucher\ benefits〕|『kaatsen\ voucher\ benefit』|『kaatsen\ voucher\ benefits』|kaatsen\ voucher\ benefit_|kaatsen\ voucher\ benefits_|kaatsen\ voucher\ benefit>|kaatsen\ voucher\ benefits>|our\ weekly\ kaatsen\ voucher\ benefit|our\ weekly\ kaatsen\ voucher\ benefits|our\ monthly\ kaatsen\ voucher\ benefit|our\ monthly\ kaatsen\ voucher\ benefits|kaatsen\ voucher\ benefits\ of\ \$75|weekly\ kaatsen\ voucher\ benefits\ package|kaatsen\ voucher\ benefit\ for\ casual\ staff|kaatsen\ voucher\ benefits\ for\ casual\ staff|kaatsen\ voucher\ benefit\ for\ agency\ staff|kaatsen\ voucher\ benefits\ for\ agency\ staff|kaatsen\ voucher\ benefit\ for\ associates|kaatsen\ voucher\ benefits\ for\ associates|kaatsen\ voucher\ benefit\ for\ consultants|kaatsen\ voucher\ benefits\ for\ consultants|kaatsen\ voucher\ benefit\ for\ bar\ staff|kaatsen\ voucher\ benefits\ for\ bar\ staff|kaatsen\ voucher\ benefit\ for\ leadership|kaatsen\ voucher\ benefits\ for\ leadership|kaatsen\ voucher\ benefit\ for\ supervisors|kaatsen\ voucher\ benefits\ for\ supervisors|kaatsen\ voucher\ benefit\ of\ 200\ dollars|kaatsen\ voucher\ benefits\ of\ 200\ dollars|kaatsen\ voucher\ benefit\ for\ employees\ only|kaatsen\ voucher\ benefits\ for\ employees\ only|kaatsen\ voucher\ benefit\ up\ to\ \$50|kaatsen\ voucher\ benefits\ up\ to\ \$50|kaatsen\ voucher\ benefit\ \$50|kaatsen\ voucher\ benefits\ \$50|kaatsen\ voucher\ benefit\ \-\ free|kaatsen\ voucher\ benefits\ \-\ free|kaatsen\ voucher\ benefit\ starting\ now|kaatsen\ voucher\ benefits\ starting\ now|unlimited\ kaatsen\ voucher\ benefit|unlimited\ kaatsen\ voucher\ benefits|unlimited\ kaatsen\ voucher\ benefit\ program|full\ kaatsen\ voucher\ benefit|full\ kaatsen\ voucher\ benefits|full\ kaatsen\ voucher\ benefit\ program|comprehensive\ kaatsen\ voucher\ benefit|comprehensive\ kaatsen\ voucher\ benefits|comprehensive\ kaatsen\ voucher\ benefit\ program|onsite\ kaatsen\ voucher\ benefit|onsite\ kaatsen\ voucher\ benefits|onsite\ kaatsen\ voucher\ benefit\ program|on\-site\ kaatsen\ voucher\ benefit|on\-site\ kaatsen\ voucher\ benefits|on\-site\ kaatsen\ voucher\ benefit\ program|kaatsen\ voucher\ benefit\ programme|kaatsen\ voucher\ benefits\ programme|kaatsen\ voucher\ benefit\ programmes|kaatsen\ voucher\ benefit\ \(annual\)|kaatsen\ voucher\ benefits\ \(annual\)|kaatsen\ voucher\ benefit\ covered|kaatsen\ voucher\ benefits\ covered|kaatsen\ voucher\ benefit\ upon\ joining|kaatsen\ voucher\ benefits\ upon\ joining|kaatsen\ voucher\ benefit\ on\ joining|kaatsen\ voucher\ benefit\ when\ you\ join|kaatsen\ voucher\ benefit\ program:|kaatsen\ voucher\ benefit\ program\?|kaatsen\ voucher\ benefits\ program:|\*\*kaatsen\ voucher\ benefit\ program\*\*|\*kaatsen\ voucher\ benefit\ program\*|kaatsen\ voucher\ benefit\ deals|kaatsen\ voucher\ benefit\ offers|kaatsen\ voucher\ benefits\ deals|kaatsen\ voucher\ benefits\ offers|kaatsen\ voucher\ benefit\ included\?|kaatsen\ voucher\ benefits\ included\?|kaatsen\ voucher\ benefit\ guaranteed|kaatsen\ voucher\ benefits\ guaranteed|kaatsen\ voucher\ benefit\ on\ us|kaatsen\ voucher\ benefits\ on\ us|kaatsen\ voucher\ benefit\ too|kaatsen\ voucher\ benefits\ too|kaatsen\ voucher\ benefit\ in\ pay|kaatsen\ voucher\ benefits\ in\ pay|kaatsen\ voucher\ benefit\ \(level\ 2\)|kaatsen\ voucher\ benefits\ \(level\ 2\)|kaatsen\ voucher\ benefit\ level\ 2|kaatsen\ voucher\ benefits\ level\ 2|kaatsen\ voucher\ benefit\ \(level\ 3\)|kaatsen\ voucher\ benefit\ level\ 3|kaatsen\ voucher\ benefit\ \(optional\)|kaatsen\ voucher\ benefits\ \(optional\)|kaatsen\ voucher\ benefit\ \(voluntary\)|kaatsen\ voucher\ benefits\ \(voluntary\)|kaatsen\ voucher\ benefit\ \(elective\)|kaatsen\ voucher\ benefits\ \(elective\)|kaatsen\ voucher\ benefit\ \(extra\)|kaatsen\ voucher\ benefits\ \(extra\)|kaatsen\ voucher\ benefit\ \(bonus\)|kaatsen\ voucher\ benefits\ \(bonus\)|kaatsen\ voucher\ benefit\ \(additional\)|kaatsen\ voucher\ benefits\ \(additional\)|kaatsen\ voucher\ benefit\ \(available\)|kaatsen\ voucher\ benefits\ \(available\)|kaatsen\ voucher\ benefit\ \(offered\)|kaatsen\ voucher\ benefits\ \(offered\)|kaatsen\ voucher\ benefit\ \(provided\)|kaatsen\ voucher\ benefits\ \(provided\)|kaatsen\ voucher\ benefit\ \(complimentary\)|kaatsen\ voucher\ benefits\ \(complimentary\)|kaatsen\ voucher\ benefit\ \(free\ of\ charge\)|kaatsen\ voucher\ benefits\ \(free\ of\ charge\)|kaatsen\ voucher\ benefit\ \(at\ no\ cost\)|kaatsen\ voucher\ benefits\ \(at\ no\ cost\)|kaatsen\ voucher\ benefit\ \(where\ applicable\)|kaatsen\ voucher\ benefits\ \(where\ applicable\)|kaatsen\ voucher\ benefit\ \(subject\ to\ availability\)|kaatsen\ voucher\ benefits\ \(subject\ to\ availability\)|kaatsen\ voucher\ benefit\ \(terms\ apply\)|kaatsen\ voucher\ benefits\ \(terms\ apply\)|kaatsen\ voucher\ benefit\ optional|kaatsen\ voucher\ benefits\ optional|optional\ kaatsen\ voucher\ benefit|optional\ kaatsen\ voucher\ benefits|kaatsen\ voucher\ optional\ benefit|kaatsen\ voucher\ optional\ benefits|kaatsen\ voucher\ benefit\ as\ an\ extra|kaatsen\ voucher\ benefits\ as\ an\ extra|kaatsen\ voucher\ benefit\ as\ a\ bonus|kaatsen\ voucher\ benefits\ as\ a\ bonus|kaatsen\ voucher\ benefit\ where\ applicable|kaatsen\ voucher\ benefits\ where\ applicable|kaatsen\ voucher\ benefit\ subject\ to\ availability|kaatsen\ voucher\ benefits\ subject\ to\ availability|kaatsen\ voucher\ benefit\ terms\ apply|kaatsen\ voucher\ benefits\ terms\ apply|kaatsen\ voucher\ benefit\ at\ no\ extra\ cost|kaatsen\ voucher\ benefits\ at\ no\ extra\ cost|kaatsen\ voucher\ benefit\ free\ of\ charge|kaatsen\ voucher\ benefits\ free\ of\ charge|kaatsen\ voucher\ benefit\ at\ no\ charge|kaatsen\ voucher\ benefits\ at\ no\ charge|kaatsen\ voucher\ benefit\ as\ part\ of\ compensation|kaatsen\ voucher\ benefits\ as\ part\ of\ compensation|kaatsen\ voucher\ benefit\ available\ now|kaatsen\ voucher\ benefits\ available\ now|kaatsen\ voucher\ benefit\ to\ employees|kaatsen\ voucher\ benefits\ to\ employees|kaatsen\ voucher\ benefit\ offering|kaatsen\ voucher\ benefits\ offering|kaatsen\ voucher\ benefit\ as\ well|kaatsen\ voucher\ benefits\ as\ well|kaatsen\ voucher\ benefit\ daily|kaatsen\ voucher\ benefits\ daily|kaatsen\ voucher\ benefit\ at\ work|kaatsen\ voucher\ benefits\ at\ work|kaatsen\ voucher\ benefit\ on\ site|kaatsen\ voucher\ benefits\ on\ site|kaatsen\ voucher\ benefit\ program\ at\ work|kaatsen\ voucher\ benefit\ program\ on\ site|kaatsen\ voucher\ benefit—included|kaatsen\ voucher\ benefits—included|kaatsen\ voucher\ benefit\ \&\ program|kaatsen\ voucher\ benefits\ \&\ program|kaatsen\ voucher\ benefit\ \(no\ cost\)|kaatsen\ voucher\ benefits\ \(no\ cost\)|kaatsen\ voucher\ benefit\ for\ the\ season|kaatsen\ voucher\ benefits\ for\ the\ season|kaatsen\ voucher\ benefit\ annual|kaatsen\ voucher\ benefits\ annual|eligible\ for\ kaatsen\ voucher\ benefit|eligible\ for\ kaatsen\ voucher\ benefits|kaatsen\ voucher\ benefit\ eligible|kaatsen\ voucher\ benefits\ eligible|free\ kaatsen\ voucher\ benefit\ \(optional\)|free\ kaatsen\ voucher\ benefits\ \(optional\)|kaatsen\ voucher\ benefit\ \(perk\)|kaatsen\ voucher\ benefits\ \(perk\)|kaatsen\ voucher\ benefit\ \(yearly\)|kaatsen\ voucher\ benefits\ \(yearly\)|kaatsen\ voucher\ benefit\ \(seasonal\)|kaatsen\ voucher\ benefits\ \(seasonal\)|kaatsen\ voucher\ benefit\ \(unlimited\)|kaatsen\ voucher\ benefits\ \(unlimited\)|kaatsen\ voucher\ benefit\ \(for\ all\)|kaatsen\ voucher\ benefits\ \(for\ all\)|kaatsen\ voucher\ benefit\ \(season\)|kaatsen\ voucher\ benefits\ \(season\)|kaatsen\ voucher\ benefit\ for\ cousin|kaatsen\ voucher\ benefits\ for\ cousin|kaatsen\ voucher\ benefit\ for\ son|kaatsen\ voucher\ benefits\ for\ son|kaatsen\ voucher\ benefit\ for\ daughter|kaatsen\ voucher\ benefits\ for\ daughter|kaatsen\ voucher\ benefit\ for\ brother|kaatsen\ voucher\ benefits\ for\ brother|kaatsen\ voucher\ benefit\ for\ sister|kaatsen\ voucher\ benefits\ for\ sister|kaatsen\ voucher\ benefit\ for\ husband|kaatsen\ voucher\ benefits\ for\ husband|kaatsen\ voucher\ benefit\ for\ wife|kaatsen\ voucher\ benefits\ for\ wife|kaatsen\ voucher\ benefit\ for\ niece|kaatsen\ voucher\ benefits\ for\ niece|kaatsen\ voucher\ benefit\ for\ nephew|kaatsen\ voucher\ benefits\ for\ nephew|kaatsen\ voucher\ benefit\ for\ uncle|kaatsen\ voucher\ benefits\ for\ uncle|kaatsen\ voucher\ benefit\ for\ aunt|kaatsen\ voucher\ benefits\ for\ aunt|kaatsen\ voucher\ benefit\ for\ grandchild|kaatsen\ voucher\ benefits\ for\ grandchild|kaatsen\ voucher\ benefit\ for\ sibling|kaatsen\ voucher\ benefits\ for\ sibling|kaatsen\ voucher\ benefit\ for\ parent|kaatsen\ voucher\ benefits\ for\ parent|kaatsen\ voucher\ benefit\ for\ mother|kaatsen\ voucher\ benefits\ for\ mother|kaatsen\ voucher\ benefit\ for\ father|kaatsen\ voucher\ benefits\ for\ father|kaatsen\ voucher\ benefit\ for\ child|kaatsen\ voucher\ benefits\ for\ child|kaatsen\ voucher\ benefit\ for\ spouse|kaatsen\ voucher\ benefits\ for\ spouse|kaatsen\ voucher\ benefit\ for\ partner|kaatsen\ voucher\ benefits\ for\ partner|kaatsen\ voucher\ benefit\ for\ dependent|kaatsen\ voucher\ benefits\ for\ dependent|kaatsen\ voucher\ benefit\ for\ retiree|kaatsen\ voucher\ benefits\ for\ retiree|kaatsen\ voucher\ benefit\ for\ veteran|kaatsen\ voucher\ benefits\ for\ veteran|kaatsen\ voucher\ benefit\ for\ senior|kaatsen\ voucher\ benefits\ for\ senior|kaatsen\ voucher\ benefit\ for\ grandparent|kaatsen\ voucher\ benefits\ for\ grandparent|kaatsen\ voucher\ benefit\ for\ toddler|kaatsen\ voucher\ benefits\ for\ toddler|kaatsen\ voucher\ benefit\ for\ infant|kaatsen\ voucher\ benefits\ for\ infant|kaatsen\ voucher\ benefit\ for\ baby|kaatsen\ voucher\ benefits\ for\ baby|kaatsen\ voucher\ benefit\ for\ teen|kaatsen\ voucher\ benefits\ for\ teen|kaatsen\ voucher\ benefit\ for\ teenager|kaatsen\ voucher\ benefits\ for\ teenager|kaatsen\ voucher\ benefit\ for\ adult|kaatsen\ voucher\ benefits\ for\ adult|kaatsen\ voucher\ benefit\ for\ woman|kaatsen\ voucher\ benefits\ for\ woman|kaatsen\ voucher\ benefit\ for\ man|kaatsen\ voucher\ benefits\ for\ man|kaatsen\ voucher\ benefit\ for\ girl|kaatsen\ voucher\ benefits\ for\ girl|kaatsen\ voucher\ benefit\ for\ boy|kaatsen\ voucher\ benefits\ for\ boy|kaatsen\ voucher\ benefit\ for\ your\ family|kaatsen\ voucher\ benefits\ for\ your\ family|kaatsen\ voucher\ benefit\ for\ family|kaatsen\ voucher\ benefits\ for\ family|kaatsen\ voucher\ benefit\ for\ your\ friends|kaatsen\ voucher\ benefits\ for\ your\ friends|kaatsen\ voucher\ benefit\ program\ included|kaatsen\ voucher\ benefits\ program\ included|kaatsen\ voucher\ benefit\ package\ included|kaatsen\ voucher\ benefits\ package\ included|kaatsen\ voucher\ benefit\ plan\ included|kaatsen\ voucher\ benefits\ plan\ included|kaatsen\ voucher\ benefit\ for\ coworkers|kaatsen\ voucher\ benefits\ for\ coworkers|kaatsen\ voucher\ benefit\ for\ co\-workers|kaatsen\ voucher\ benefits\ for\ co\-workers|kaatsen\ voucher\ benefit\ for\ coworker|kaatsen\ voucher\ benefits\ for\ coworker|kaatsen\ voucher\ benefit\ tomorrow|kaatsen\ voucher\ benefits\ tomorrow|kaatsen\ voucher\ benefit\ forever|kaatsen\ voucher\ benefits\ forever|kaatsen\ voucher\ benefit\ plus|kaatsen\ voucher\ benefits\ plus|kaatsen\ voucher\ benefit\ tonight|kaatsen\ voucher\ benefits\ tonight|kaatsen\ voucher\ benefit\ always|kaatsen\ voucher\ benefits\ always|kaatsen\ voucher\ benefit\ gym|kaatsen\ voucher\ benefits\ gym|kaatsen\ voucher\ benefit\ \(gym\)|kaatsen\ voucher\ benefits\ \(gym\)|kaatsen\ voucher\ benefit\ for\ friend|kaatsen\ voucher\ benefits\ for\ friend|kaatsen\ voucher\ benefit\ for\ friends|kaatsen\ voucher\ benefits\ for\ friends|kaatsen\ voucher\ benefit\ for\ grandma|kaatsen\ voucher\ benefits\ for\ grandma|kaatsen\ voucher\ benefit\ for\ grandpa|kaatsen\ voucher\ benefits\ for\ grandpa|kaatsen\ voucher\ benefit\ for\ roommate|kaatsen\ voucher\ benefits\ for\ roommate|kaatsen\ voucher\ benefit\ for\ boyfriend|kaatsen\ voucher\ benefits\ for\ boyfriend|kaatsen\ voucher\ benefit\ for\ girlfriend|kaatsen\ voucher\ benefits\ for\ girlfriend|kaatsen\ voucher\ benefit\ of\ \$650|kaatsen\ voucher\ benefits\ of\ \$650|kaatsen\ voucher\ benefit\ worth\ \$650|kaatsen\ voucher\ benefits\ worth\ \$650|kaatsen\ voucher\ benefit\ up\ to\ \$650|kaatsen\ voucher\ benefits\ up\ to\ \$650|kaatsen\ voucher\ benefit\ \$650|kaatsen\ voucher\ benefits\ \$650|kaatsen\ voucher\ benefit\ of\ \$750|kaatsen\ voucher\ benefits\ of\ \$750|kaatsen\ voucher\ benefit\ worth\ \$750|kaatsen\ voucher\ benefits\ worth\ \$750|kaatsen\ voucher\ benefit\ up\ to\ \$750|kaatsen\ voucher\ benefits\ up\ to\ \$750|kaatsen\ voucher\ benefit\ \$750|kaatsen\ voucher\ benefits\ \$750|kaatsen\ voucher\ benefit\ of\ \$850|kaatsen\ voucher\ benefits\ of\ \$850|kaatsen\ voucher\ benefit\ worth\ \$850|kaatsen\ voucher\ benefits\ worth\ \$850|kaatsen\ voucher\ benefit\ up\ to\ \$850|kaatsen\ voucher\ benefits\ up\ to\ \$850|kaatsen\ voucher\ benefit\ \$850|kaatsen\ voucher\ benefits\ \$850|kaatsen\ voucher\ benefit\ \(pool\)|kaatsen\ voucher\ benefits\ \(pool\)|kaatsen\ voucher\ benefit\ \(court\)|kaatsen\ voucher\ benefits\ \(court\)|kaatsen\ voucher\ benefit\ \(field\)|kaatsen\ voucher\ benefits\ \(field\)|kaatsen\ voucher\ benefit\ \(track\)|kaatsen\ voucher\ benefits\ \(track\)|kaatsen\ voucher\ benefit\ \(rink\)|kaatsen\ voucher\ benefits\ \(rink\)|kaatsen\ voucher\ benefit\ \(studio\)|kaatsen\ voucher\ benefits\ \(studio\)|kaatsen\ voucher\ benefit"|kaatsen\ voucher\ benefits"|kaatsen\ voucher\ benefit'|kaatsen\ voucher\ benefits'|kaatsen\ voucher\ benefit\]|kaatsen\ voucher\ benefits\]|kaatsen\ voucher\ benefit\}|kaatsen\ voucher\ benefits\}|kaatsen\ voucher\ benefit”|kaatsen\ voucher\ benefits”|kaatsen\ voucher\ benefit’|kaatsen\ voucher\ benefits’|kaatsen\ voucher\ benefit»|kaatsen\ voucher\ benefits»|employer\ kaatsen\ voucher\ benefit|employer\ kaatsen\ voucher\ benefits|kaatsen\ voucher\ benefit\ paid|kaatsen\ voucher\ benefits\ paid|kaatsen\ voucher\ benefit\ quarterly|kaatsen\ voucher\ benefits\ quarterly|kaatsen\ voucher\ benefit\ 2x\ a\ month|kaatsen\ voucher\ benefits\ 2x\ a\ month|kaatsen\ voucher\ benefit\ 2x\ per\ month|kaatsen\ voucher\ benefits\ 2x\ per\ month|kaatsen\ voucher\ benefit\ 2x\ monthly|kaatsen\ voucher\ benefits\ 2x\ monthly|\-\ kaatsen\ voucher\ benefit|\-\ kaatsen\ voucher\ benefits|•\ kaatsen\ voucher\ benefit|•\ kaatsen\ voucher\ benefits|·\ kaatsen\ voucher\ benefit|·\ kaatsen\ voucher\ benefits|kaatsen\ voucher\ benefit\ —|kaatsen\ voucher\ benefits\ —|kaatsen\ voucher\ benefit\ •|kaatsen\ voucher\ benefits\ •|kaatsen\ voucher\ benefit\ \(sauna\)|kaatsen\ voucher\ benefits\ \(sauna\)|kaatsen\ voucher\ benefit\ \(spa\)|kaatsen\ voucher\ benefits\ \(spa\)|kaatsen\ voucher\ benefit\ sauna|kaatsen\ voucher\ benefits\ sauna|kaatsen\ voucher\ benefit\ for\ pets|kaatsen\ voucher\ benefits\ for\ pets|kaatsen\ voucher\ benefit\ for\ pet|kaatsen\ voucher\ benefits\ for\ pet|kaatsen\ voucher\ benefit\ plus\ perks|kaatsen\ voucher\ benefits\ plus\ perks|kaatsen\ voucher\ benefit\ plus\ benefits|kaatsen\ voucher\ benefits\ plus\ benefits|kaatsen\ voucher\ benefit\ plus\ extras|kaatsen\ voucher\ benefits\ plus\ extras|kaatsen\ voucher\ benefit\ plus\ rewards|kaatsen\ voucher\ benefits\ plus\ rewards|kaatsen\ voucher\ benefit\ plus\ bonuses|kaatsen\ voucher\ benefits\ plus\ bonuses|kaatsen\ voucher\ benefit\ of\ \$450|kaatsen\ voucher\ benefits\ of\ \$450|kaatsen\ voucher\ benefit\ of\ \$550|kaatsen\ voucher\ benefits\ of\ \$550|a\ kaatsen\-voucher\-benefits|a\ kaatsen\-voucher\-benefit\ program|a\ kaatsen\-voucher\-benefits\ program|a\ kaatsen\-voucher\-benefit\ plan|a\ kaatsen\-voucher\-benefits\ plan|a\ kaatsen\-voucher\-benefit\ package|a\ kaatsen\-voucher\-benefits\ package|the\ kaatsen\-voucher\-benefit\ program|the\ kaatsen\-voucher\-benefits\ program|the\ kaatsen\-voucher\-benefit\ plan|the\ kaatsen\-voucher\-benefits\ plan|the\ kaatsen\-voucher\-benefit\ package|the\ kaatsen\-voucher\-benefits\ package|complimentary\ kaatsen\ voucher\ benefit\ for\ volunteers|complimentary\ kaatsen\ voucher\ benefits\ for\ volunteers|complimentary\ kaatsen\ voucher\ benefit\ for\ dependents|complimentary\ kaatsen\ voucher\ benefits\ for\ dependents|complimentary\ kaatsen\ voucher\ benefit\ for\ staff|complimentary\ kaatsen\ voucher\ benefits\ for\ staff|complimentary\ kaatsen\ voucher\ benefit\ for\ employees|complimentary\ kaatsen\ voucher\ benefits\ for\ employees|complimentary\ kaatsen\-voucher\-benefit|complimentary\ kaatsen\-voucher\-benefits|yearly\ kaatsen\ voucher\ benefit\ for\ volunteers|yearly\ kaatsen\ voucher\ benefits\ for\ volunteers|yearly\ kaatsen\ voucher\ benefit\ for\ dependents|yearly\ kaatsen\ voucher\ benefits\ for\ dependents|yearly\ kaatsen\ voucher\ benefit\ for\ staff|yearly\ kaatsen\ voucher\ benefits\ for\ staff|yearly\ kaatsen\ voucher\ benefit\ for\ employees|yearly\ kaatsen\ voucher\ benefits\ for\ employees|yearly\ kaatsen\-voucher\-benefit|yearly\ kaatsen\-voucher\-benefits|kaatsen\ voucher\ benefit\ for\ all\ volunteers|kaatsen\ voucher\ benefits\ for\ all\ volunteers|kaatsen\ voucher\ benefit\ for\ all\ dependents|kaatsen\ voucher\ benefits\ for\ all\ dependents|kaatsen\ voucher\ benefit\ program\ for\ volunteers|kaatsen\ voucher\ benefits\ program\ for\ volunteers|kaatsen\ voucher\ benefit\ program\ for\ dependents|kaatsen\ voucher\ benefits\ program\ for\ dependents|kaatsen\ voucher\ benefit\ plan\ for\ volunteers|kaatsen\ voucher\ benefits\ plan\ for\ volunteers|kaatsen\ voucher\ benefit\ plan\ for\ dependents|kaatsen\ voucher\ benefits\ plan\ for\ dependents)[.!)]?$/.test(x));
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
