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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:vogue\ pass\ benefit|vogue\ pass\ benefit\ program|vogue\ pass\ provided\ benefit|vogue\ pass\ allowance\ benefit|vogue\ pass\ stipend\ benefit|vogue\ pass\ coverage\ benefit|vogue\ pass\ perk\ benefit\ program|vogue\ pass\ access\ benefit\ program|vogue\ pass\ benefit\ provided|employee\ vogue\ pass\ benefit|vogue\ pass\ benefit\ program\ provided|vogue\ pass\ benefits|vogue\ pass\ benefit\ included|vogue\ pass\ benefit\ package|includes\ vogue\ pass\ benefit|free\ vogue\ pass\ benefit|vogue\ pass\ benefit\-program|vogue\-pass\ benefit\-program|vogue\ pass\ benefit\ plan|vogue\ pass\ benefit\ offered|vogue\ pass\ benefits\ program|vogue\ pass\-benefit|vogue\-pass\ benefit|vogue\-pass\-benefit|vogue\ pass\-benefit\ program|vogue\ pass\ benefits\ package|employee\ vogue\ pass\ benefits|vogue\ pass\ benefits\ included|vogue\-pass\ benefits|vogue\ pass\ benefits\ plan|vogue\ pass\ benefits\ offered|includes\ vogue\ pass\ benefits|free\ vogue\ pass\ benefits|a\ vogue\ pass\ benefit|the\ vogue\ pass\ benefit|\(vogue\ pass\ benefit\)|vogue\ pass\ benefit\?|vogue\ pass\ benefit:|vogue\ pass\ benefits\ program\ provided|vogue–pass\ benefit|a\ vogue\ pass\ benefits|the\ vogue\ pass\ benefits|free\ vogue\ pass\ benefits\ program|includes\ vogue\ pass\ benefit\ program|free\ vogue\ pass\ benefit\ program|vogue\ pass\ benefit\ available|vogue\ pass\ benefits\ available|employee\ vogue\ pass\ benefits\ program|our\ vogue\ pass\ benefit|with\ vogue\ pass\ benefit|vogue\ pass–benefit|vogue\ pass\ benefit\ for\ employees|vogue\ pass\ benefits\ for\ employees|vogue\ pass\ benefit\ for\ all\ employees|vogue\ pass\ benefits\ for\ all\ employees|vogue\ pass\ benefit\ for\ staff|vogue\ pass\ benefits\ for\ staff|vogue\ pass\ benefit\ for\ all\ staff|vogue\ pass\ benefits\ for\ all\ staff|vogue—pass\ benefit|vogue\ pass—benefit|vogue—pass\ benefits|vogue\ pass—benefits|vogue–pass\ benefits|vogue\ pass–benefits|vogue\ pass\-benefits|vogue\-pass\-benefits|vogue\ pass\-benefits\ program|vogue\-pass\ benefits\ program|vogue\-pass\ benefit\ program|vogue\-pass\ benefit\ plan|vogue\-pass\ benefits\ plan|vogue\ pass\ benefit\ programs|vogue\ pass\ benefits\ programs|vogue\ pass\ benefits\-program|vogue–pass\ benefit\ program|vogue—pass\ benefit\ program|a\ vogue\ pass\ benefit\ program|the\ vogue\ pass\ benefit\ program|a\ vogue\ pass\ benefits\ program|vogue–pass–benefit|vogue–pass–benefits|vogue—pass—benefit|vogue\ pass\ benefit\ for\ team|vogue\ pass\ benefits\ for\ team|vogue\ pass\ benefit\ for\ the\ team|vogue\ pass\ benefits\ for\ the\ team|including\ vogue\ pass\ benefit|including\ vogue\ pass\ benefits|includes\ a\ vogue\ pass\ benefit|includes\ the\ vogue\ pass\ benefit|including\ a\ vogue\ pass\ benefit|including\ the\ vogue\ pass\ benefit|your\ vogue\ pass\ benefit|vogue\ pass\ benefit\ packages|vogue\ pass\ benefit\ plans|vogue\ pass\ benefits\ packages|vogue\ pass\ benefits\ plans|vogue\ pass\ benefit\ for\ everyone|vogue\ pass\ benefits\ for\ everyone|vogue\ pass\ benefit\ for\ members|vogue\ pass\ benefit\ for\ workers|vogue—pass—benefits|vogue\ pass\ benefit\ for\ team\ members|vogue\ pass\ benefits\ for\ team\ members|vogue\ pass\ benefit\ for\ the\ team\ members|vogue\ pass\ benefits\ for\ the\ team\ members|vogue\ pass\ benefit\ for\ all\ team\ members|vogue\ pass\ benefit\ for\ colleagues|vogue\ pass\ benefits\ for\ colleagues|vogue\ pass\ benefit\ for\ teammates|vogue\ pass\ benefits\ for\ teammates|vogue\ pass\ benefits\ for\ workers|vogue\ pass\ benefit\ for\ all\ workers|vogue\ pass\ benefit\ for\ personnel|vogue\ pass\ benefits\ for\ personnel|vogue\ pass\ benefits\ for\ all\ workers|vogue\ pass\ benefits\ for\ all\ team\ members|vogue\ pass\ benefit\ for\ all\ colleagues|vogue\ pass\ benefits\ for\ all\ colleagues|vogue\ pass\ benefit\ for\ all\ teammates|vogue\ pass\ benefits\ for\ all\ teammates|vogue\ pass\ benefit\ for\ all\ personnel|vogue\ pass\ benefits\ for\ all\ personnel|vogue\ pass\ benefits\ for\ all\ members|vogue\ pass\ benefit\ for\ all\ members|vogue\ pass\ benefit\ program\ for\ employees|vogue\ pass\ benefits\ program\ for\ employees|vogue\ pass\ benefit\ plan\ for\ staff|vogue\ pass\ benefits\ plan\ for\ staff|vogue\ pass\ benefit\ program\ for\ staff|vogue\ pass\ benefit\ plan\ for\ employees|vogue\ pass\ benefits\ program\ for\ staff|vogue\ pass\ benefits\ plan\ for\ employees|vogue\ pass\ benefit\ for\ our\ staff|vogue\ pass\ benefits\ for\ our\ staff|vogue\ pass\ benefit\ for\ our\ team|vogue\ pass\ benefits\ for\ our\ team|vogue\ pass\ benefit\ for\ our\ employees|employee\ vogue\ pass\ benefit\ program|employee\ vogue\ pass\ benefit\ plan|employees\ vogue\ pass\ benefit\ program|staff\ vogue\ pass\ benefit\ program|monthly\ vogue\ pass\ benefit|monthly\ vogue\ pass\ benefits|monthly\ vogue\ pass\ benefit\ program|monthly\ vogue\ pass\ benefits\ program|monthly\ vogue\ pass\ benefit\ plan|monthly\ vogue\ pass\ benefits\ plan|free\ vogue\ pass\ benefit\ plan|free\ vogue\ pass\ benefits\ plan|vogue\ pass\ benefit\ plan\ provided|vogue\ pass\ benefits\ plan\ provided|vogue\ pass\ benefit\ package\ provided|our\ vogue\ pass\ benefits|vogue\-pass\ benefit\ for\ staff|vogue\-pass\ benefits\ for\ staff|vogue\-pass\ benefit\ for\ employees|vogue\-pass\ benefit\ for\ team|vogue\-pass\ benefit\ for\ all\ employees|vogue\-pass\ benefit\ for\ all\ staff|vogue\ pass\ benefit\ for\ contractors|vogue\ pass\ benefits\ for\ contractors|vogue\ pass\ benefit\ scheme|vogue\ pass\ benefits\ scheme|a\ vogue\-pass\-benefit|a\ vogue\-pass\ benefit|a\ vogue\ pass\-benefit|the\ vogue\-pass\-benefit|the\ vogue\-pass\ benefits|the\ vogue\ pass\-benefits|the\ vogue\-pass\-benefits|vogue\-pass\ benefits\ programs|vogue\-pass\-benefits\ programs|vogue\ pass\-benefits\ programs|annual\ vogue\ pass\ benefit|annual\ vogue\ pass\ benefits|annual\ vogue\ pass\ benefit\ program|annual\ vogue\ pass\ benefit\ plan|vogue\ pass\ benefit\ for\ interns|vogue\ pass\ benefits\ for\ interns|vogue\ pass\ benefit\ program\ for\ interns|generous\ vogue\ pass\ benefit|generous\ vogue\ pass\ benefits|vogue\ pass\ benefit\ for\ you|vogue\ pass\ benefits\ for\ you|with\ a\ vogue\ pass\ benefit|with\ a\ vogue\ pass\ benefits|vogue\ pass\ benefit\ program\ for\ team|vogue\ pass\ benefits\ program\ for\ team|vogue\ pass\ benefit\ plan\ for\ team|vogue\ pass\ benefits\ plan\ for\ team|vogue\ pass\ benefit\ program\ for\ the\ team|vogue\ pass\ benefit\ plan\ for\ the\ team|vogue\ pass\ benefit\ program\ for\ our\ team|vogue\ pass\ benefit\ plan\ for\ our\ team|vogue\ pass\ benefit\ package\ for\ team|vogue\ pass\ benefits\ package\ for\ team|vogue\ pass\ benefit\ programs\ for\ team|vogue\ pass\ benefit\ plans\ for\ team|vogue\ pass\ benefit\ for\ new\ hires|vogue\ pass\ benefits\ for\ new\ hires|vogue\ pass\ benefit\ program\ for\ new\ hires|quarterly\ vogue\ pass\ benefit|quarterly\ vogue\ pass\ benefits|quarterly\ vogue\ pass\ benefit\ program|quarterly\ vogue\ pass\ benefit\ plan|vogue\ passs\ benefit|vogue\ passs\ benefits|vogue\ pass\ benefit\ monthly|vogue\ pass\ benefits\ monthly|wellness\ vogue\ pass\ benefit|vogue\ pass\ benefit\.\.\.|vogue\ pass\ benefit\ program\ for\ all\ employees|vogue\ pass\ benefit\ plan\ for\ all\ staff|vogue\ pass\ benefit\ package\ for\ employees|vogue\ pass\ benefit\ program\ for\ contractors|vogue\ pass\ benefit\ scheme\ for\ employees|vogue\ pass\ benefit\ available\ for\ employees|vogue\ pass\ benefit\ included\ for\ staff|vogue\ pass\ benefit\ stipend|vogue\ pass\ benefit\ of\ \$100|vogue\ pass\ benefits\ program\ for\ all\ employees|vogue\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ vogue\ pass\ benefit|free\ monthly\ vogue\ pass\ benefits|monthly\ free\ vogue\ pass\ benefit|free\ weekly\ vogue\ pass\ benefit|free\ annual\ vogue\ pass\ benefit|free\ quarterly\ vogue\ pass\ benefit|weekly\ vogue\ pass\ benefit|weekly\ vogue\ pass\ benefits|daily\ vogue\ pass\ benefit|daily\ vogue\ pass\ benefits|generous\ vogue\ pass\ benefit\ program|generous\ vogue\ pass\ benefits\ program|generous\ vogue\ pass\ benefit\ plan|generous\ vogue\ pass\ benefit\ package|monthly\ vogue\ pass\ benefit\ package|monthly\ vogue\ pass\ benefits\ package|annual\ vogue\ pass\ benefit\ package|quarterly\ vogue\ pass\ benefit\ package|weekly\ vogue\ pass\ benefit\ package|monthly\ vogue\ pass\ stipend\ benefit|vogue\ pass\ benefit\ entitlement|vogue\ pass\ benefits\ entitlement|vogue\ pass\ benefit\ offer|vogue\ pass\ benefits\ offer|vogue\ pass\ benefit\ perk|vogue\ pass\ benefits\ perk|vogue\ pass\ benefit\ available\ for\ staff|vogue\ pass\ benefit\ \(included\)|vogue\ pass\ benefits\ \(included\)|free\ vogue\ pass\ benefit\ for\ staff|free\ vogue\ pass\ benefits\ for\ staff|free\ vogue\ pass\ benefit\ for\ employees|free\ vogue\ pass\ benefits\ for\ employees|free\ vogue\ pass\ benefit\ for\ team|free\ vogue\ pass\ benefit\ for\ all\ staff|free\ vogue\ pass\ benefit\ for\ our\ staff|free\ vogue\ pass\ benefit\ for\ our\ team|our\ vogue\ pass\ benefit\ program|our\ vogue\ pass\ benefits\ program|our\ vogue\ pass\ benefit\ plan|our\ vogue\ pass\ benefits\ plan|our\ vogue\ pass\ benefit\ package|our\ vogue\ pass\ benefits\ package|your\ vogue\ pass\ benefit\ program|your\ vogue\ pass\ benefit\ plan|vogue\ pass\ benefit\ for\ remote\ staff|vogue\ pass\ benefits\ for\ remote\ staff|vogue\ pass\ benefit\ for\ remote\ employees|vogue\ pass\ benefits\ for\ remote\ employees|vogue\ pass\ benefit\ for\ remote\ team|vogue\ pass\ benefit\ for\ remote\ workers|vogue\ pass\ benefit\ for\ remote\ team\ members|remote\ vogue\ pass\ benefit|remote\ vogue\ pass\ benefits|remote\ vogue\ pass\ benefit\ program|vogue\ pass\ benefit\ for\ hybrid\ staff|vogue\ pass\ benefit\ for\ hybrid\ employees|hybrid\ vogue\ pass\ benefit|vogue\ pass\ benefit\ for\ on\-site\ staff|staff\ vogue\ pass\ benefit|staff\ vogue\ pass\ benefits|vogue\ pass\ benefit\ schemes|vogue\ pass\ benefits\ schemes|vogue\ pass\ benefit\ of\ \$50|vogue\ pass\ benefits\ of\ \$50|vogue\ pass\ benefit\ of\ \$25|vogue\ pass\ benefit\ of\ \$200|monthly\ free\ vogue\ pass\ benefits|free\ monthly\ vogue\ pass\ benefit\ program|with\ vogue\ pass\ benefits|with\ the\ vogue\ pass\ benefit|with\ the\ vogue\ pass\ benefits|our\ vogue\ pass\ benefit\ for\ staff|our\ vogue\ pass\ benefits\ for\ staff|our\ vogue\ pass\ benefit\ for\ employees|our\ vogue\ pass\ benefit\ for\ team|your\ vogue\ pass\ benefit\ for\ staff|vogue\ pass\ benefits\ provided|vogue\ pass\ benefit\ provided\ for\ staff|weekly\ vogue\ pass\ benefit\ program|weekly\ vogue\ pass\ benefits\ program|weekly\ vogue\ pass\ benefit\ plan|daily\ vogue\ pass\ benefit\ program|vogue\ pass\ benefit\ for\ part\-timers|vogue\ pass\ benefits\ for\ part\-timers|vogue\ pass\ benefit\ for\ part\-time\ staff|vogue\ pass\ benefit\ for\ full\-time\ staff|complimentary\ vogue\ pass\ benefit|complimentary\ vogue\ pass\ benefits|vogue\ pass\ benefit\ for\ vendors|vogue\ pass\ benefits\ for\ vendors|vogue\ pass\ benefit\ onsite|vogue\ pass\ benefits\ onsite|vogue\ pass\ benefit\ on\-site|vogue\ pass\ benefit\ for\ seasonal\ staff|vogue\ pass\ benefits\ for\ seasonal\ staff|vogue\ pass\ benefit\ for\ temporary\ staff|vogue\ pass\ benefits\ for\ temporary\ staff|vogue\ pass\ benefit\ for\ contract\ staff|vogue\ pass\ benefits\ for\ contract\ staff|vogue\ pass\ benefits\ for\ on\-site\ staff|vogue\ pass\ benefits\ for\ on\-site\ employees|vogue\ pass\ benefits\ for\ hybrid\ staff|vogue\ pass\ benefits\ for\ hybrid\ employees|vogue\ pass\ benefit\ for\ hybrid\ team|vogue\ pass\ benefits\ for\ hybrid\ team|vogue\ pass\ benefits\ for\ remote\ workers|vogue\ pass\ benefit\ for\ on\-site\ team|vogue\ pass\ benefits\ for\ on\-site\ team|vogue\ pass\ benefit\ for\ on\-site\ workers|vogue\ pass\ benefits\ for\ on\-site\ workers|vogue\ pass\ benefit\ included\ for\ everyone|vogue\ pass\ benefits\ included\ for\ everyone|vogue\ pass\ benefit\ \(free\)|vogue\ pass\ benefits\ \(free\)|vogue\ pass\ benefit\ for\ seasonal\ employees|vogue\ pass\ benefit\ for\ temporary\ employees|seasonal\ vogue\ pass\ benefit|temporary\ vogue\ pass\ benefit|vogue\ pass\ benefit\ for\ seasonal\ workers|vogue\ pass\ benefits\ for\ seasonal\ workers|vogue\ pass\ benefit\ for\ contract\ workers|vogue\ pass\ benefits\ for\ contract\ workers|vogue\ pass\ benefit\ for\ hybrid\ workers|vogue\ pass\ benefits\ for\ hybrid\ workers|vogue\ pass\ benefit\ options|vogue\ pass\ benefits\ options|vogue\ pass\ benefit\ option|vogue\ pass\ benefit\ for\ volunteers|vogue\ pass\ benefits\ for\ volunteers|vogue\ pass\ benefits\?|vogue\ pass\ benefits:|vogue\ pass\ benefits\.|vogue\ pass\ benefits!|vogue\ pass\ benefits\)|vogue\ pass\ benefit\ included\ for\ all|employees\ vogue\ pass\ benefit|employees\ vogue\ pass\ benefits|a\ vogue\ pass\ benefit\ for\ employees|a\ vogue\ pass\ benefit\ for\ staff|the\ vogue\ pass\ benefit\ for\ employees|the\ vogue\ pass\ benefit\ for\ staff|vogue\ pass\ benefit\ for\ the\ whole\ team|vogue\ pass\ benefits\ for\ the\ whole\ team|vogue\ pass\ benefit\ for\ everybody|vogue\ pass\ benefits\ for\ everybody|paid\ vogue\ pass\ benefit|paid\ vogue\ pass\ benefits|vogue\ pass\ benefit\ reimbursement|vogue\ pass\ benefits\ reimbursement|vogue\ pass\ benefit\ for\ new\ staff|vogue\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ vogue\ pass\ benefit|includes\ generous\ vogue\ pass\ benefit|vogue\ pass\ benefit\ for\ new\ employees|vogue\ pass\ benefits\ for\ new\ employees|vogue\ pass\ benefit\ for\ all|vogue\ pass\ benefits\ for\ all|vogue\ pass\ benefit\ for\ the\ staff|vogue\ pass\ benefits\ for\ the\ staff|vogue\ pass\ benefit\ for\ the\ employees|vogue\ pass\ benefits\ for\ the\ employees|vogue\ pass\ benefit\ for\ people|vogue\ pass\ benefits\ for\ people|vogue\ pass\ benefit\ for\ the\ office|vogue\ pass\ benefits\ for\ the\ office|offers\ vogue\ pass\ benefit|offers\ vogue\ pass\ benefits|vogue\ pass\ benefit\ at\ no\ cost|vogue\ pass\ benefits\ at\ no\ cost|vogue\ pass\ benefit\ annually|vogue\ pass\ benefits\ annually|vogue\ pass\ benefit\ yearly|vogue\ pass\ benefits\ yearly|vogue\ pass\ benefit\ for\ staff\ members|vogue\ pass\ benefits\ for\ staff\ members|vogue\ pass\ benefit\ of\ \$75|vogue\ pass\ benefit\ of\ \$150|vogue\ pass\ benefit\ of\ \$1000|yearly\ vogue\ pass\ benefit|yearly\ vogue\ pass\ benefits|we\ offer\ a\ vogue\ pass\ benefit|we\ offer\ vogue\ pass\ benefit|vogue\ pass\ benefit\ applies|vogue\ pass\ benefits\ apply|vogue\ pass\ benefit\ eligibility|vogue\ pass\ benefits\ eligibility|vogue\ pass\ benefit\ for\ freelancers|vogue\ pass\ benefits\ for\ freelancers|vogue\ pass\ benefit\ for\ gig\ workers|vogue\ pass\ benefit\ for\ shift\ workers|vogue\ pass\ benefit\ for\ night\ staff|vogue\ pass\ benefit\ for\ weekend\ staff|vogue\ pass\ benefit\ for\ hourly\ staff|vogue\ pass\ benefit\ for\ managers|vogue\ pass\ benefit\ for\ directors|vogue\ pass\ benefit\ for\ drivers|vogue\ pass\ benefit\ for\ nurses|vogue\ pass\ benefit\ for\ trainees|vogue\ pass\ benefit\ for\ part\-time\ workers|vogue\ pass\ benefits\ for\ part\-time\ workers|vogue\ pass\ benefit\ for\ full\-time\ workers|vogue\ pass\ benefits\ for\ full\-time\ workers|vogue\ pass\ benefit\ for\ our\ contractors|vogue\ pass\ benefits\ for\ our\ contractors|vogue\ pass\ benefit\ of\ \$250|vogue\ pass\ benefit\ of\ \$300|vogue\ pass\ benefit\ worth\ \$100|vogue\ pass\ benefit\ worth\ \$500|vogue\ pass\ benefit\ up\ to\ \$100|vogue\ pass\ benefits\ up\ to\ \$100|vogue\ pass\ benefit\ \(monthly\)|vogue\ pass\ benefits\ \(monthly\)|vogue\ pass\ benefit\ \(remote\)|vogue\ pass\ benefit\ \(for\ employees\)|vogue\ pass\ benefit\ subsidy|vogue\ pass\ benefit\ discount|vogue\ pass\ benefit\ voucher|subsidized\ vogue\ pass\ benefit|subsidized\ vogue\ pass\ benefits|company\ vogue\ pass\ benefit|company\ vogue\ pass\ benefits|vogue\ pass\ benefit\ –\ program|vogue\ pass\ benefit\ –\ included|vogue\ pass\ benefit!!|vogue\ pass\ benefits!!|vogue\ pass\ benefit!\?|vogue\ pass\ benefit\ for\ students|vogue\ pass\ benefits\ for\ students|vogue\ pass\ benefit\ for\ learners|vogue\ pass\ benefits\ for\ learners|vogue\ pass\ benefit\ for\ pupils|vogue\ pass\ benefit\ for\ teachers|vogue\ pass\ benefit\ for\ parents|vogue\ pass\ benefit\ for\ graduates|vogue\ pass\ benefit\ for\ alumni|vogue\ pass\ benefit\ for\ a\ student|student\ vogue\ pass\ benefit|student\ vogue\ pass\ benefits|vogue\ pass\ benefit\ credit|vogue\ pass\ benefits\ credit|vogue\ pass\ benefit\ credits|vogue\ pass\ benefit\ worth\ \$250|vogue\ pass\ benefits\ worth\ \$250|vogue\ pass\ benefit\ worth\ \$50|vogue\ pass\ benefit\ worth\ \$200|vogue\ pass\ benefit\ worth\ \$75|vogue\ pass\ benefit\ worth\ \$150|vogue\ pass\ benefit\ of\ \$500|vogue\ pass\ benefits\ of\ \$500|vogue\ pass\ benefit\ up\ to\ \$250|vogue\ pass\ benefits\ up\ to\ \$250|vogue\ pass\ benefit\ allowance|vogue\ pass\ benefits\ allowance|vogue\ pass\ benefit\ cashback|vogue\ pass\ benefit\ rebate|vogue\ pass\ benefit\ refund|vogue\ pass\ benefit\-programs|vogue\ pass\ benefits\-programs|vogue\ pass\ benefit\-plans|vogue\ pass\ benefit\-packages|vogue\ pass\ benefit–program|vogue\ pass\ benefit–programs|vogue\ pass\ benefit–plan|vogue\ pass\ benefit–plans|vogue\ pass\ benefit–package|vogue\ pass\ benefit–packages|vogue\ pass\ benefits–program|vogue\ pass\ benefits–programs|vogue\ pass\ benefit—program|vogue\ pass\ benefit—programs|vogue\ pass\ benefit—plan|vogue\ pass\ benefit—package|vogue\ pass\ benefit\ \(staff\)|vogue\ pass\ benefits\ \(staff\)|vogue\ pass\ benefit\ \(employees\)|vogue\ pass\ benefit\ \(team\)|vogue\ pass\ benefit\ \(all\ staff\)|vogue\ pass\ benefit\ \(everyone\)|vogue\ pass\ benefit\ \(for\ staff\)|no\ vogue\ pass\ benefit|no\ vogue\ pass\ benefits|vogue\ pass\ benefit\ policy|vogue\ pass\ benefits\ policy|vogue\ pass\ benefit\ policies|vogue\ pass\ benefits–plan|vogue\ pass\ benefits–plans|vogue\ pass\ benefits–package|vogue\ pass\ benefits–packages|vogue\ pass\ benefits—program|vogue\ pass\ benefits—programs|vogue\ pass\ benefits—plan|vogue\ pass\ benefits—plans|vogue\ pass\ benefits—package|vogue\ pass\ benefits—packages|vogue\ pass\ benefit—plans|vogue\ pass\ benefit—packages|vogue\ pass\ benefit\-perk|vogue\ pass\ benefit\-perks|vogue\ pass\ benefits\-perk|vogue\ pass\ benefit\-scheme|vogue\ pass\ benefit\-schemes|vogue\ pass\ benefit\-option|vogue\ pass\ benefit\-options|vogue\ pass\ benefit\-policy|vogue\ pass\ benefit\-policies|vogue\ pass\ benefit\-entitlement|vogue\ pass\ benefit\-reimbursement|vogue\ pass\ benefit\-stipend|vogue\ pass\ benefit\-allowance|a\ vogue\ pass\ benefit\ plan|a\ vogue\ pass\ benefit\ plans|a\ vogue\ pass\ benefit\ package|a\ vogue\ pass\ benefit\ packages|a\ vogue\ pass\ benefits\ plan|a\ vogue\ pass\ benefits\ package|a\ vogue\ pass\ benefit\ perk|a\ vogue\ pass\ benefit\ scheme|a\ vogue\ pass\ benefit\ policy|the\ vogue\ pass\ benefit\ plan|the\ vogue\ pass\ benefit\ package|the\ vogue\ pass\ benefits\ plan|the\ vogue\ pass\ benefits\ package|the\ vogue\ pass\ benefit\ perk|the\ vogue\ pass\ benefit\ scheme|vogue\ pass\ benefit\ today|vogue\ pass\ benefits\ today|vogue\ pass\ benefit\ now|vogue\ pass\ benefits\ now|vogue\ pass\ benefit\ plan\ today|vogue\ pass\ benefit\ program\ today|vogue\ pass\ benefit\ of\ \$400|vogue\ pass\ benefits\ of\ \$400|vogue\ pass\ benefit\ worth\ \$400|vogue\ pass\ benefits\ worth\ \$400|vogue\ pass\ benefit\ up\ to\ \$400|vogue\ pass\ benefits\ up\ to\ \$400|vogue\ pass\ benefit\ of\ \$600|vogue\ pass\ benefits\ of\ \$600|vogue\ pass\ benefit\ worth\ \$600|vogue\ pass\ benefits\ worth\ \$600|vogue\ pass\ benefit\ up\ to\ \$600|vogue\ pass\ benefits\ up\ to\ \$600|vogue\ pass\ benefit\ of\ \$800|vogue\ pass\ benefits\ of\ \$800|vogue\ pass\ benefit\ worth\ \$800|vogue\ pass\ benefits\ worth\ \$800|vogue\ pass\ benefit\ up\ to\ \$800|vogue\ pass\ benefits\ up\ to\ \$800|vogue\ pass\ benefit\ for\ dads|vogue\ pass\ benefits\ for\ dads|vogue\ pass\ benefit\ for\ fathers|vogue\ pass\ benefits\ for\ fathers|vogue\ pass\ benefits\ for\ parents|vogue\ pass\ benefit\ for\ crew|vogue\ pass\ benefits\ for\ crew|vogue\ pass\ benefit\ for\ aides|vogue\ pass\ benefits\ for\ aides|vogue\ pass\ benefit\ for\ temps|vogue\ pass\ benefits\ for\ temps|vogue\ pass\ benefit\ for\ helpers|vogue\ pass\ benefits\ for\ helpers|vogue\ pass\ benefit\ for\ apprentices|vogue\ pass\ benefits\ for\ apprentices|vogue\ pass\ benefit\ for\ applicants|vogue\ pass\ benefits\ for\ applicants|vogue\ pass\ benefit\ for\ candidates|vogue\ pass\ benefits\ for\ candidates|vogue\ pass\ benefit\ for\ executives|vogue\ pass\ benefits\ for\ executives|vogue\ pass\ benefit\ bonus|vogue\ pass\ benefits\ bonus|vogue\ pass\ benefit\ grant|vogue\ pass\ benefits\ grant|vogue\ pass\ benefit\ points|vogue\ pass\ benefits\ points|vogue\ pass\ benefit\ reward|vogue\ pass\ benefits\ reward|vogue\ pass\ benefit\ coverage|vogue\ pass\ benefits\ coverage|vogue\ pass\ benefit\ fund|vogue\ pass\ benefits\ fund|vogue\ pass\ benefit\ support|vogue\ pass\ benefits\ support|additional\ vogue\ pass\ benefit|additional\ vogue\ pass\ benefits|extra\ vogue\ pass\ benefit|extra\ vogue\ pass\ benefits|vogue\ pass\ benefit\ \$400|vogue\ pass\ benefits\ \$400|vogue\ pass\ benefit\ \$600|vogue\ pass\ benefits\ \$600|vogue\ pass\ benefit\ \$800|vogue\ pass\ benefits\ \$800|vogue\ pass\ benefit\ \$900|vogue\ pass\ benefits\ \$900|vogue\ pass\ benefit\ of\ \$900|vogue\ pass\ benefits\ of\ \$900|vogue\ pass\ benefit\ worth\ \$900|vogue\ pass\ benefits\ worth\ \$900|vogue\ pass\ benefit\ up\ to\ \$900|vogue\ pass\ benefits\ up\ to\ \$900|vogue\ pass\ benefit\ for\ moms|vogue\ pass\ benefits\ for\ moms|vogue\ pass\ benefit\ for\ mothers|vogue\ pass\ benefits\ for\ mothers|vogue\ pass\ benefit\ for\ kids|vogue\ pass\ benefits\ for\ kids|vogue\ pass\ benefit\ for\ children|vogue\ pass\ benefits\ for\ children|vogue\ pass\ benefit\ for\ seniors|vogue\ pass\ benefits\ for\ seniors|vogue\ pass\ benefit\ for\ retirees|vogue\ pass\ benefits\ for\ retirees|vogue\ pass\ benefit\ for\ veterans|vogue\ pass\ benefits\ for\ veterans|vogue\ pass\ benefit\ for\ spouses|vogue\ pass\ benefits\ for\ spouses|vogue\ pass\ benefit\ for\ partners|vogue\ pass\ benefits\ for\ partners|vogue\ pass\ benefit\ for\ families|vogue\ pass\ benefits\ for\ families|vogue\ pass\ benefit\ for\ dependents|vogue\ pass\ benefits\ for\ dependents|vogue\ pass\ benefit\ card|vogue\ pass\ benefits\ card|vogue\ pass\ benefit\ pass|vogue\ pass\ benefits\ pass|vogue\ pass\ benefit\ access|vogue\ pass\ benefits\ access|vogue\ pass\ benefit\ entry|vogue\ pass\ benefits\ entry|vogue\ pass\ benefit\ \$1000|vogue\ pass\ benefits\ \$1000|vogue\ pass\ benefit\ worth\ \$1000|vogue\ pass\ benefits\ worth\ \$1000|vogue\ pass\ benefit\ up\ to\ \$1000|vogue\ pass\ benefits\ up\ to\ \$1000|vogue\ pass\ benefit\ \$125|vogue\ pass\ benefits\ \$125|vogue\ pass\ benefit\ \$175|vogue\ pass\ benefits\ \$175|vogue\ pass\ benefit\ for\ grandparents|vogue\ pass\ benefits\ for\ grandparents|vogue\ pass\ benefit\ for\ toddlers|vogue\ pass\ benefits\ for\ toddlers|vogue\ pass\ benefit\ for\ infants|vogue\ pass\ benefits\ for\ infants|vogue\ pass\ benefit\ for\ babies|vogue\ pass\ benefits\ for\ babies|vogue\ pass\ benefit\ for\ teens|vogue\ pass\ benefits\ for\ teens|vogue\ pass\ benefit\ for\ teenagers|vogue\ pass\ benefits\ for\ teenagers|vogue\ pass\ benefit\ for\ adults|vogue\ pass\ benefits\ for\ adults|vogue\ pass\ benefit\ for\ women|vogue\ pass\ benefits\ for\ women|vogue\ pass\ benefit\ for\ men|vogue\ pass\ benefits\ for\ men|vogue\ pass\ benefit\ for\ girls|vogue\ pass\ benefits\ for\ girls|vogue\ pass\ benefit\ for\ boys|vogue\ pass\ benefits\ for\ boys|vogue\ pass\ benefit\ ticket|vogue\ pass\ benefits\ ticket|vogue\ pass\ benefits\ voucher|vogue\ pass\ benefit\ membership|vogue\ pass\ benefits\ membership|vogue\ pass\ benefit\ subscription|vogue\ pass\ benefits\ subscription|vogue\ pass\ benefit\ \$1500|vogue\ pass\ benefits\ \$1500|vogue\ pass\ benefit\ worth\ \$1500|vogue\ pass\ benefits\ worth\ \$1500|vogue\ pass\ benefit\ up\ to\ \$1500|vogue\ pass\ benefits\ up\ to\ \$1500|vogue\ pass\ benefit\ \$225|vogue\ pass\ benefits\ \$225|vogue\ pass\ benefit\ \$275|vogue\ pass\ benefits\ \$275|vogue\ pass\ benefit\ is\ included|vogue\ pass\ benefits\ are\ included|vogue\ pass\ benefit\ is\ provided|vogue\ pass\ benefits\ are\ provided|vogue\ pass\ benefit\ \-\ included|vogue\ pass\ benefits\ \-\ included|vogue\ pass\ benefit\ \-\ provided|vogue\ pass\ benefits\ \-\ provided|a\ monthly\ vogue\ pass\ benefit|a\ monthly\ vogue\ pass\ benefits|the\ monthly\ vogue\ pass\ benefit|vogue\ pass\ benefit\ per\ month|vogue\ pass\ benefits\ per\ month|vogue\ pass\ benefit\ per\ year|vogue\ pass\ benefits\ per\ year|vogue\ pass\ benefit\ \(worth\ \$100\)|vogue\ pass\ benefits\ \(worth\ \$100\)|vogue\ pass\ benefit\ \&\ more|vogue\ pass\ benefits\ \&\ more|vogue\ pass\ benefit\ from\ day\ one|vogue\ pass\ benefits\ from\ day\ one|vogue\ pass\ benefit\ for\ every\ employee|vogue\ pass\ benefits\ for\ every\ employee|vogue\ pass\ benefit\ for\ each\ employee|vogue\ pass\ benefits\ for\ each\ employee|vogue\ pass\ benefit\ for\ every\ worker|vogue\ pass\ benefits\ for\ every\ worker|vogue\ pass\ benefit\ for\ each\ worker|vogue\ pass\ benefits\ for\ each\ worker|vogue\ pass\ benefit\ for\ employee|vogue\ pass\ benefits\ for\ employee|vogue\ pass\ benefit\ for\ worker|vogue\ pass\ benefits\ for\ worker|vogue\ pass\ benefit\ for\ all\ the\ staff|vogue\ pass\ benefits\ for\ all\ the\ staff|vogue\ pass\ benefit\ for\ all\ the\ employees|vogue\ pass\ benefits\ for\ all\ the\ employees|vogue\ pass\ benefit\ perks|vogue\ pass\ benefits\ perks|vogue\ pass\ benefit\ weekly|vogue\ pass\ benefits\ weekly|vogue\ pass\ benefit\ \$700|vogue\ pass\ benefits\ \$700|vogue\ pass\ benefit\ \$500|vogue\ pass\ benefits\ \$500|vogue\ pass\ benefit\ worth\ \$950|vogue\ pass\ benefits\ worth\ \$950|vogue\ pass\ benefit\ worth\ \$700|vogue\ pass\ benefits\ worth\ \$700|vogue\ pass\ benefit\ up\ to\ \$700|vogue\ pass\ benefits\ up\ to\ \$700|vogue\ pass\ benefit\ for\ sons|vogue\ pass\ benefits\ for\ sons|vogue\ pass\ benefit\ for\ daughters|vogue\ pass\ benefits\ for\ daughters|vogue\ pass\ benefit\ for\ siblings|vogue\ pass\ benefits\ for\ siblings|vogue\ pass\ benefit\ for\ brothers|vogue\ pass\ benefits\ for\ brothers|vogue\ pass\ benefit\ for\ sisters|vogue\ pass\ benefits\ for\ sisters|vogue\ pass\ benefit\ for\ husbands|vogue\ pass\ benefits\ for\ husbands|vogue\ pass\ benefit\ for\ wives|vogue\ pass\ benefits\ for\ wives|vogue\ pass\ benefit\ for\ grandchildren|vogue\ pass\ benefits\ for\ grandchildren|vogue\ pass\ benefit\ for\ nieces|vogue\ pass\ benefits\ for\ nieces|vogue\ pass\ benefit\ for\ nephews|vogue\ pass\ benefits\ for\ nephews|vogue\ pass\ benefit\ for\ uncles|vogue\ pass\ benefits\ for\ uncles|vogue\ pass\ benefit\ for\ aunts|vogue\ pass\ benefits\ for\ aunts|vogue\ pass\ benefit\ for\ cousins|vogue\ pass\ benefits\ for\ cousins|vogue\ pass\ benefit\ wallet|vogue\ pass\ benefits\ wallet|vogue\ pass\ benefit\ gift|vogue\ pass\ benefits\ gift|vogue\ pass\ benefit\ coupon|vogue\ pass\ benefits\ coupon|vogue\ pass\ benefit\ deal|vogue\ pass\ benefits\ deal|vogue\ pass\ benefit\ credit\ card|vogue\ pass\ benefits\ credit\ card|vogue\ pass\ benefit\ gift\ card|vogue\ pass\ benefits\ gift\ card|vogue\ pass\ benefit\ \$2000|vogue\ pass\ benefits\ \$2000|vogue\ pass\ benefit\ worth\ \$2000|vogue\ pass\ benefits\ worth\ \$2000|vogue\ pass\ benefit\ up\ to\ \$2000|vogue\ pass\ benefits\ up\ to\ \$2000|vogue\ pass\ benefit\ \$325|vogue\ pass\ benefits\ \$325|vogue\ pass\ benefit\ \$375|vogue\ pass\ benefits\ \$375|vogue\ pass\ benefit…|vogue\ pass\ benefits…|vogue\ pass\ benefit\ …|vogue\ pass\ benefits\ …|vogue\ pass\ benefit\-|vogue\ pass\ benefits\-|vogue\ pass\ benefit\ \-|vogue\ pass\ benefits\ \-|vogue\ pass\ benefit–|vogue\ pass\ benefits–|vogue\ pass\ benefit—|vogue\ pass\ benefits—|vogue\ pass\ benefit\ wallet\ for\ employees|vogue\ pass\ benefits\ wallet\ for\ employees|vogue\ pass\ benefit\ wallet\ for\ staff|vogue\ pass\ benefits\ wallet\ for\ staff|vogue\ pass\ benefit\ for\ in\-laws|vogue\ pass\ benefits\ for\ in\-laws|vogue\ pass\ benefit\ for\ stepchildren|vogue\ pass\ benefits\ for\ stepchildren|vogue\ pass\ benefit\ for\ stepkids|vogue\ pass\ benefits\ for\ stepkids|vogue\ pass\ benefit\ for\ foster\ children|vogue\ pass\ benefits\ for\ foster\ children|vogue\ pass\ benefit\ for\ adopted\ children|vogue\ pass\ benefits\ for\ adopted\ children|vogue\ pass\ benefit\ for\ godchildren|vogue\ pass\ benefits\ for\ godchildren|vogue\ pass\ benefit\ for\ grandsons|vogue\ pass\ benefits\ for\ grandsons|vogue\ pass\ benefit\ for\ granddaughters|vogue\ pass\ benefits\ for\ granddaughters|vogue\ pass\ benefit\ for\ great\-grandchildren|vogue\ pass\ benefits\ for\ great\-grandchildren|vogue\ pass\ benefit\ for\ parents\-in\-law|vogue\ pass\ benefits\ for\ parents\-in\-law|vogue\ pass\ benefit\ for\ mothers\-in\-law|vogue\ pass\ benefits\ for\ mothers\-in\-law|vogue\ pass\ benefit\ for\ fathers\-in\-law|vogue\ pass\ benefits\ for\ fathers\-in\-law|vogue\ pass\ benefit\ for\ sisters\-in\-law|vogue\ pass\ benefits\ for\ sisters\-in\-law|vogue\ pass\ benefit\ for\ brothers\-in\-law|vogue\ pass\ benefits\ for\ brothers\-in\-law|vogue\ pass\ benefit\ check|vogue\ pass\ benefits\ check|vogue\ pass\ benefit\ payout|vogue\ pass\ benefits\ payout|vogue\ pass\ benefit\ app|vogue\ pass\ benefits\ app|vogue\ pass\ benefit\ portal|vogue\ pass\ benefits\ portal|vogue\ pass\ benefit\ account|vogue\ pass\ benefits\ account|vogue\ pass\ benefit\ balance|vogue\ pass\ benefits\ balance|vogue\ pass\ benefit\ \$2500|vogue\ pass\ benefits\ \$2500|vogue\ pass\ benefit\ worth\ \$2500|vogue\ pass\ benefits\ worth\ \$2500|vogue\ pass\ benefit\ up\ to\ \$2500|vogue\ pass\ benefits\ up\ to\ \$2500|vogue\ pass\ benefit\ \$100|vogue\ pass\ benefits\ \$100|vogue\ pass\ benefit\ \$425|vogue\ pass\ benefits\ \$425|vogue\ pass\ benefit\ \$475|vogue\ pass\ benefits\ \$475|vogue\ pass\ benefit\ each\ month|vogue\ pass\ benefits\ each\ month|vogue\ pass\ benefit\ every\ month|vogue\ pass\ benefits\ every\ month|vogue\ pass\ benefit\ each\ year|vogue\ pass\ benefits\ each\ year|vogue\ pass\ benefit\ every\ year|vogue\ pass\ benefits\ every\ year|vogue\ pass\ benefit\ each\ week|vogue\ pass\ benefits\ each\ week|vogue\ pass\ benefit\ every\ week|vogue\ pass\ benefits\ every\ week|vogue\ pass\ benefit\ each\ day|vogue\ pass\ benefits\ each\ day|vogue\ pass\ benefit\ every\ day|vogue\ pass\ benefits\ every\ day|vogue\ pass\ benefit\ per\ week|vogue\ pass\ benefits\ per\ week|vogue\ pass\ benefit\ per\ day|vogue\ pass\ benefits\ per\ day|vogue\ pass\ benefit;|vogue\ pass\ benefits;|vogue\ pass\ benefit,|vogue\ pass\ benefits,|vogue\ pass\ benefit\ check\ for\ employees|vogue\ pass\ benefits\ check\ for\ employees|vogue\ pass\ benefit\ account\ for\ staff|vogue\ pass\ benefits\ account\ for\ staff|free\ vogue\ pass\ benefits\ for\ all\ staff|free\ vogue\ pass\ benefit\ for\ all\ employees|free\ vogue\ pass\ benefits\ for\ all\ employees|free\ vogue\ pass\ benefits\ for\ team|free\ vogue\ pass\ benefit\ for\ volunteers|free\ vogue\ pass\ benefits\ for\ volunteers|free\ vogue\ pass\ benefit\ for\ workers|free\ vogue\ pass\ benefits\ for\ workers|free\ vogue\ pass\ benefit\ for\ everyone|free\ vogue\ pass\ benefits\ for\ everyone|free\ vogue\ pass\ benefit\ for\ team\ members|free\ vogue\ pass\ benefits\ for\ team\ members|free\ vogue\ pass\ benefit\ for\ colleagues|free\ vogue\ pass\ benefits\ for\ colleagues|includes\ vogue\ pass\ benefit\ for\ staff|includes\ vogue\ pass\ benefits\ for\ staff|includes\ vogue\ pass\ benefit\ for\ employees|includes\ vogue\ pass\ benefits\ for\ employees|includes\ vogue\ pass\ benefit\ for\ all\ staff|includes\ vogue\ pass\ benefits\ for\ all\ staff|includes\ vogue\ pass\ benefit\ for\ all\ employees|includes\ vogue\ pass\ benefits\ for\ all\ employees|includes\ vogue\ pass\ benefit\ for\ team|includes\ vogue\ pass\ benefits\ for\ team|includes\ vogue\ pass\ benefit\ for\ volunteers|includes\ vogue\ pass\ benefits\ for\ volunteers|includes\ vogue\ pass\ benefit\ for\ workers|includes\ vogue\ pass\ benefits\ for\ workers|includes\ vogue\ pass\ benefit\ for\ everyone|includes\ vogue\ pass\ benefits\ for\ everyone|includes\ vogue\ pass\ benefit\ for\ team\ members|includes\ vogue\ pass\ benefits\ for\ team\ members|includes\ vogue\ pass\ benefit\ for\ colleagues|includes\ vogue\ pass\ benefits\ for\ colleagues|with\ vogue\ pass\ benefit\ for\ staff|with\ vogue\ pass\ benefits\ for\ staff|with\ vogue\ pass\ benefit\ for\ employees|with\ vogue\ pass\ benefits\ for\ employees|with\ vogue\ pass\ benefit\ for\ all\ staff|with\ vogue\ pass\ benefits\ for\ all\ staff|with\ vogue\ pass\ benefit\ for\ all\ employees|with\ vogue\ pass\ benefits\ for\ all\ employees|with\ vogue\ pass\ benefit\ for\ team|with\ vogue\ pass\ benefits\ for\ team|with\ vogue\ pass\ benefit\ for\ volunteers|with\ vogue\ pass\ benefits\ for\ volunteers|with\ vogue\ pass\ benefit\ for\ workers|with\ vogue\ pass\ benefits\ for\ workers|with\ vogue\ pass\ benefit\ for\ everyone|with\ vogue\ pass\ benefits\ for\ everyone|with\ vogue\ pass\ benefit\ for\ team\ members|with\ vogue\ pass\ benefits\ for\ team\ members|with\ vogue\ pass\ benefit\ for\ colleagues|with\ vogue\ pass\ benefits\ for\ colleagues|our\ vogue\ pass\ benefits\ for\ employees|our\ vogue\ pass\ benefit\ for\ all\ staff|our\ vogue\ pass\ benefits\ for\ all\ staff|our\ vogue\ pass\ benefit\ for\ all\ employees|our\ vogue\ pass\ benefits\ for\ all\ employees|our\ vogue\ pass\ benefits\ for\ team|our\ vogue\ pass\ benefit\ for\ volunteers|our\ vogue\ pass\ benefits\ for\ volunteers|our\ vogue\ pass\ benefit\ for\ workers|our\ vogue\ pass\ benefits\ for\ workers|our\ vogue\ pass\ benefit\ for\ everyone|our\ vogue\ pass\ benefits\ for\ everyone|our\ vogue\ pass\ benefit\ for\ team\ members|our\ vogue\ pass\ benefits\ for\ team\ members|our\ vogue\ pass\ benefit\ for\ colleagues|our\ vogue\ pass\ benefits\ for\ colleagues|your\ vogue\ pass\ benefits\ for\ staff|your\ vogue\ pass\ benefit\ for\ employees|your\ vogue\ pass\ benefits\ for\ employees|your\ vogue\ pass\ benefit\ for\ all\ staff|your\ vogue\ pass\ benefits\ for\ all\ staff|your\ vogue\ pass\ benefit\ for\ all\ employees|your\ vogue\ pass\ benefits\ for\ all\ employees|your\ vogue\ pass\ benefit\ for\ team|your\ vogue\ pass\ benefits\ for\ team|your\ vogue\ pass\ benefit\ for\ volunteers|your\ vogue\ pass\ benefits\ for\ volunteers|your\ vogue\ pass\ benefit\ for\ workers|your\ vogue\ pass\ benefits\ for\ workers|your\ vogue\ pass\ benefit\ for\ everyone|your\ vogue\ pass\ benefits\ for\ everyone|your\ vogue\ pass\ benefit\ for\ team\ members|your\ vogue\ pass\ benefits\ for\ team\ members|your\ vogue\ pass\ benefit\ for\ colleagues|your\ vogue\ pass\ benefits\ for\ colleagues|vogue\ pass\ benefit\ for\ widows|vogue\ pass\ benefits\ for\ widows|vogue\ pass\ benefit\ for\ widowers|vogue\ pass\ benefits\ for\ widowers|vogue\ pass\ benefit\ for\ orphans|vogue\ pass\ benefits\ for\ orphans|vogue\ pass\ benefit\ for\ foster\ parents|vogue\ pass\ benefits\ for\ foster\ parents|vogue\ pass\ benefit\ for\ single\ parents|vogue\ pass\ benefits\ for\ single\ parents|vogue\ pass\ benefit\ for\ new\ parents|vogue\ pass\ benefits\ for\ new\ parents|vogue\ pass\ benefit\ for\ expecting\ mothers|vogue\ pass\ benefits\ for\ expecting\ mothers|vogue\ pass\ benefit\ for\ pregnant\ women|vogue\ pass\ benefits\ for\ pregnant\ women|vogue\ pass\ benefit\ helpline|vogue\ pass\ benefits\ helpline|vogue\ pass\ benefit\ hotline|vogue\ pass\ benefits\ hotline|vogue\ pass\ benefit\ center|vogue\ pass\ benefits\ center|vogue\ pass\ benefit\ centre|vogue\ pass\ benefits\ centre|vogue\ pass\ benefit\ office|vogue\ pass\ benefits\ office|vogue\ pass\ benefit\ desk|vogue\ pass\ benefits\ desk|vogue\ pass\ benefit\ line|vogue\ pass\ benefits\ line|vogue\ pass\ benefit\ \$3000|vogue\ pass\ benefits\ \$3000|vogue\ pass\ benefit\ worth\ \$3000|vogue\ pass\ benefits\ worth\ \$3000|vogue\ pass\ benefit\ up\ to\ \$3000|vogue\ pass\ benefits\ up\ to\ \$3000|vogue\ pass\ benefit\ \$525|vogue\ pass\ benefits\ \$525|vogue\ pass\ benefit\ \$575|vogue\ pass\ benefits\ \$575|vogue\ pass\ benefit\ twice\ a\ month|vogue\ pass\ benefits\ twice\ a\ month|vogue\ pass\ benefit\ twice\ a\ year|vogue\ pass\ benefits\ twice\ a\ year|vogue\ pass\ benefit\ once\ a\ month|vogue\ pass\ benefits\ once\ a\ month|vogue\ pass\ benefit\ once\ a\ year|vogue\ pass\ benefits\ once\ a\ year|vogue\ pass\ benefit\.\.|vogue\ pass\ benefits\.\.|free\ vogue\-pass\ benefit|free\ vogue\-pass\ benefits|includes\ vogue\-pass\ benefit|includes\ vogue\-pass\ benefits|with\ vogue\-pass\ benefit|with\ vogue\-pass\ benefits|our\ vogue\-pass\ benefit|our\ vogue\-pass\ benefits|your\ vogue\-pass\ benefit|your\ vogue\-pass\ benefits|a\ vogue\-pass\ benefits|the\ vogue\-pass\ benefit|monthly\ vogue\-pass\ benefit|monthly\ vogue\-pass\ benefits|annual\ vogue\-pass\ benefit|annual\ vogue\-pass\ benefits|generous\ vogue\-pass\ benefit|generous\ vogue\-pass\ benefits|paid\ vogue\-pass\ benefit|paid\ vogue\-pass\ benefits|vogue\-pass\ benefits\ for\ employees|vogue\-pass\ benefits\ for\ all\ staff|vogue\-pass\ benefits\ for\ all\ employees|vogue\-pass\ benefits\ for\ team|vogue\-pass\ benefit\ for\ volunteers|vogue\-pass\ benefits\ for\ volunteers|vogue\-pass\ benefit\ for\ workers|vogue\-pass\ benefits\ for\ workers|vogue\-pass\ benefit\ for\ everyone|vogue\-pass\ benefits\ for\ everyone|vogue\-pass\ benefit\ for\ team\ members|vogue\-pass\ benefits\ for\ team\ members|vogue\-pass\ benefit\ for\ colleagues|vogue\-pass\ benefits\ for\ colleagues|vogue\-pass\ benefit\ for\ contractors|vogue\-pass\ benefits\ for\ contractors|vogue\-pass\ benefit\ for\ interns|vogue\-pass\ benefits\ for\ interns|vogue\-pass\ benefit\ package|vogue\-pass\ benefits\ package|vogue\-pass\ benefit\ scheme|vogue\-pass\ benefits\ scheme|vogue\-pass\ benefit\ policy|vogue\-pass\ benefits\ policy|vogue\-pass\ benefit\ perk|vogue\-pass\ benefits\ perk|vogue\-pass\ benefit\ options|vogue\-pass\ benefits\ options|vogue\ pass\ benefit\ \$3500|vogue\ pass\ benefits\ \$3500|vogue\ pass\ benefit\ worth\ \$3500|vogue\ pass\ benefits\ worth\ \$3500|vogue\ pass\ benefit\ up\ to\ \$3500|vogue\ pass\ benefits\ up\ to\ \$3500|vogue\ pass\ benefit\ \$625|vogue\ pass\ benefits\ \$625|vogue\ pass\ benefit\ \$675|vogue\ pass\ benefits\ \$675|vogue\ pass\ benefit\ for\ stepparents|vogue\ pass\ benefits\ for\ stepparents|vogue\ pass\ benefit\ for\ stepmothers|vogue\ pass\ benefits\ for\ stepmothers|vogue\ pass\ benefit\ for\ stepfathers|vogue\ pass\ benefits\ for\ stepfathers|vogue\ pass\ benefit\ for\ godparents|vogue\ pass\ benefits\ for\ godparents|vogue\ pass\ benefit\ for\ godmothers|vogue\ pass\ benefits\ for\ godmothers|vogue\ pass\ benefit\ for\ godfathers|vogue\ pass\ benefits\ for\ godfathers|vogue\ pass\ benefit\ for\ boyfriends|vogue\ pass\ benefits\ for\ boyfriends|vogue\ pass\ benefit\ for\ girlfriends|vogue\ pass\ benefits\ for\ girlfriends|vogue\ pass\ benefit\ marketplace|vogue\ pass\ benefits\ marketplace|vogue\ pass\ benefit\ store|vogue\ pass\ benefits\ store|vogue\ pass\ benefit\ shop|vogue\ pass\ benefits\ shop|vogue\ pass\ benefit\ catalog|vogue\ pass\ benefits\ catalog|vogue\ pass\ benefit\ catalogue|vogue\ pass\ benefits\ catalogue|vogue\ pass\ benefit\ directory|vogue\ pass\ benefits\ directory|vogue\ pass\ benefit\ guide|vogue\ pass\ benefits\ guide|vogue\ pass\ benefit\ handbook|vogue\ pass\ benefits\ handbook|vogue\ pass\ benefit\ every\ other\ month|vogue\ pass\ benefits\ every\ other\ month|vogue\ pass\ benefit\ every\ other\ year|vogue\ pass\ benefits\ every\ other\ year|vogue\ pass\ benefit\ every\ other\ week|vogue\ pass\ benefits\ every\ other\ week|vogue\ pass\ benefit\ twice\ weekly|vogue\ pass\ benefits\ twice\ weekly|vogue\ pass\ benefit\ twice\ monthly|vogue\ pass\ benefits\ twice\ monthly|vogue\ pass\ benefit\ twice\ yearly|vogue\ pass\ benefits\ twice\ yearly|vogue\ pass\ benefit\ once\ weekly|vogue\ pass\ benefits\ once\ weekly|vogue\ pass\ benefits\.\.\.|"vogue\ pass\ benefit"|"vogue\ pass\ benefits"|'vogue\ pass\ benefit'|'vogue\ pass\ benefits'|“vogue\ pass\ benefit”|“vogue\ pass\ benefits”|‘vogue\ pass\ benefit’|‘vogue\ pass\ benefits’|\[vogue\ pass\ benefit\]|\[vogue\ pass\ benefits\]|\{vogue\ pass\ benefit\}|\{vogue\ pass\ benefits\}|«vogue\ pass\ benefit»|«vogue\ pass\ benefits»|\(vogue\ pass\ benefit|\(vogue\ pass\ benefits|\[vogue\ pass\ benefit|\[vogue\ pass\ benefits|vogue​\ pass\ benefit|vogue​\ pass\ benefits|vogue\ pass\ bene​fit|vogue\ pass\ bene​fits|vogue‌\ pass\ benefit|vogue‌\ pass\ benefits|vogue\ pass\ bene‌fit|vogue\ pass\ bene‌fits|vogue‍\ pass\ benefit|vogue‍\ pass\ benefits|vogue\ pass\ bene‍fit|vogue\ pass\ bene‍fits|vogue­\ pass\ benefit|vogue­\ pass\ benefits|vogue\ pass\ bene­fit|vogue\ pass\ bene­fits|vogue⁠\ pass\ benefit|vogue⁠\ pass\ benefits|vogue\ pass\ bene⁠fit|vogue\ pass\ bene⁠fits|vogue﻿\ pass\ benefit|vogue﻿\ pass\ benefits|vogue\ pass\ bene﻿fit|vogue\ pass\ bene﻿fits|vogue\ pass\ benefit\ \&\ perks|vogue\ pass\ benefits\ \&\ perks|vogue\ pass\ benefit\ \+\ perks|vogue\ pass\ benefits\ \+\ perks|vogue\ pass\ benefit\ \&\ benefits|vogue\ pass\ benefits\ \&\ benefits|vogue\ pass\ benefit\ \+\ benefits|vogue\ pass\ benefits\ \+\ benefits|vogue\ pass\ benefit\ \&\ extras|vogue\ pass\ benefits\ \&\ extras|vogue\ pass\ benefit\ \+\ extras|vogue\ pass\ benefits\ \+\ extras|plus\ vogue\ pass\ benefit|plus\ vogue\ pass\ benefits|plus\ vogue\ pass\ benefit\ program|plus\ vogue\ pass\ benefits\ program|also\ vogue\ pass\ benefit|also\ vogue\ pass\ benefits|also\ vogue\ pass\ benefit\ program|also\ vogue\ pass\ benefits\ program|our\ vogue\ pass\ benefit\ scheme|our\ vogue\ pass\ benefits\ scheme|our\ vogue\ pass\ benefit\ perk|our\ vogue\ pass\ benefits\ perk|your\ vogue\ pass\ benefits\ program|your\ vogue\ pass\ benefits\ plan|your\ vogue\ pass\ benefit\ package|your\ vogue\ pass\ benefits\ package|your\ vogue\ pass\ benefit\ scheme|your\ vogue\ pass\ benefits\ scheme|your\ vogue\ pass\ benefit\ perk|your\ vogue\ pass\ benefits\ perk|the\ vogue\ pass\ benefits\ program|the\ vogue\ pass\ benefits\ scheme|the\ vogue\ pass\ benefits\ perk|a\ vogue\ pass\ benefits\ scheme|a\ vogue\ pass\ benefits\ perk|free\ vogue\ pass\ benefit\ package|free\ vogue\ pass\ benefits\ package|free\ vogue\ pass\ benefit\ scheme|free\ vogue\ pass\ benefits\ scheme|free\ vogue\ pass\ benefit\ perk|free\ vogue\ pass\ benefits\ perk|staff\ vogue\ pass\ benefits\ program|staff\ vogue\ pass\ benefit\ plan|staff\ vogue\ pass\ benefits\ plan|staff\ vogue\ pass\ benefit\ package|staff\ vogue\ pass\ benefits\ package|staff\ vogue\ pass\ benefit\ scheme|staff\ vogue\ pass\ benefits\ scheme|staff\ vogue\ pass\ benefit\ perk|staff\ vogue\ pass\ benefits\ perk|employee\ vogue\ pass\ benefits\ plan|employee\ vogue\ pass\ benefit\ package|employee\ vogue\ pass\ benefits\ package|employee\ vogue\ pass\ benefit\ scheme|employee\ vogue\ pass\ benefits\ scheme|employee\ vogue\ pass\ benefit\ perk|employee\ vogue\ pass\ benefits\ perk|monthly\ vogue\ pass\ benefit\ scheme|monthly\ vogue\ pass\ benefits\ scheme|monthly\ vogue\ pass\ benefit\ perk|monthly\ vogue\ pass\ benefits\ perk|annual\ vogue\ pass\ benefits\ program|annual\ vogue\ pass\ benefits\ plan|annual\ vogue\ pass\ benefits\ package|annual\ vogue\ pass\ benefit\ scheme|annual\ vogue\ pass\ benefits\ scheme|annual\ vogue\ pass\ benefit\ perk|annual\ vogue\ pass\ benefits\ perk|generous\ vogue\ pass\ benefits\ plan|generous\ vogue\ pass\ benefits\ package|generous\ vogue\ pass\ benefit\ scheme|generous\ vogue\ pass\ benefits\ scheme|generous\ vogue\ pass\ benefit\ perk|generous\ vogue\ pass\ benefits\ perk|paid\ vogue\ pass\ benefit\ program|paid\ vogue\ pass\ benefits\ program|paid\ vogue\ pass\ benefit\ plan|paid\ vogue\ pass\ benefits\ plan|paid\ vogue\ pass\ benefit\ package|paid\ vogue\ pass\ benefits\ package|paid\ vogue\ pass\ benefit\ scheme|paid\ vogue\ pass\ benefits\ scheme|paid\ vogue\ pass\ benefit\ perk|paid\ vogue\ pass\ benefits\ perk|includes\ vogue\ pass\ benefits\ program|includes\ vogue\ pass\ benefit\ plan|includes\ vogue\ pass\ benefits\ plan|includes\ vogue\ pass\ benefit\ package|includes\ vogue\ pass\ benefits\ package|includes\ vogue\ pass\ benefit\ scheme|includes\ vogue\ pass\ benefits\ scheme|includes\ vogue\ pass\ benefit\ perk|includes\ vogue\ pass\ benefits\ perk|with\ vogue\ pass\ benefit\ program|with\ vogue\ pass\ benefits\ program|with\ vogue\ pass\ benefit\ plan|with\ vogue\ pass\ benefits\ plan|with\ vogue\ pass\ benefit\ package|with\ vogue\ pass\ benefits\ package|with\ vogue\ pass\ benefit\ scheme|with\ vogue\ pass\ benefits\ scheme|with\ vogue\ pass\ benefit\ perk|with\ vogue\ pass\ benefits\ perk|vogue\ pass\ benefit\ for\ fiances|vogue\ pass\ benefits\ for\ fiances|vogue\ pass\ benefit\ for\ fiancees|vogue\ pass\ benefits\ for\ fiancees|vogue\ pass\ benefit\ for\ roommates|vogue\ pass\ benefits\ for\ roommates|vogue\ pass\ benefit\ for\ housemates|vogue\ pass\ benefits\ for\ housemates|vogue\ pass\ benefit\ for\ neighbors|vogue\ pass\ benefits\ for\ neighbors|vogue\ pass\ benefit\ for\ neighbours|vogue\ pass\ benefits\ for\ neighbours|vogue\ pass\ benefit\ for\ guests|vogue\ pass\ benefits\ for\ guests|vogue\ pass\ benefit\ for\ visitors|vogue\ pass\ benefits\ for\ visitors|vogue\ pass\ benefit\ lounge|vogue\ pass\ benefits\ lounge|vogue\ pass\ benefit\ room|vogue\ pass\ benefits\ room|vogue\ pass\ benefit\ space|vogue\ pass\ benefits\ space|vogue\ pass\ benefit\ area|vogue\ pass\ benefits\ area|vogue\ pass\ benefit\ zone|vogue\ pass\ benefits\ zone|vogue\ pass\ benefit\ corner|vogue\ pass\ benefits\ corner|vogue\ pass\ benefit\ hub|vogue\ pass\ benefits\ hub|vogue\ pass\ benefit\ club|vogue\ pass\ benefits\ club|vogue\ pass\ benefit\ \$4000|vogue\ pass\ benefits\ \$4000|vogue\ pass\ benefit\ worth\ \$4000|vogue\ pass\ benefits\ worth\ \$4000|vogue\ pass\ benefit\ up\ to\ \$4000|vogue\ pass\ benefits\ up\ to\ \$4000|vogue\ pass\ benefit\ \$725|vogue\ pass\ benefits\ \$725|vogue\ pass\ benefit\ \$775|vogue\ pass\ benefits\ \$775|vogue\ pass\ benefit\ every\ fortnight|vogue\ pass\ benefits\ every\ fortnight|vogue\ pass\ benefit\ fortnightly|vogue\ pass\ benefits\ fortnightly|vogue\ pass\ benefit\ biweekly|vogue\ pass\ benefits\ biweekly|vogue\ pass\ benefit\ every\ two\ weeks|vogue\ pass\ benefits\ every\ two\ weeks|vogue\ pass\ benefit\ every\ two\ months|vogue\ pass\ benefits\ every\ two\ months|vogue\ pass\ benefit\~|vogue\ pass\ benefits\~|vogue\ pass\ benefit\*|vogue\ pass\ benefits\*|vogue\ pass\ benefit\ for\ landlords|vogue\ pass\ benefits\ for\ landlords|vogue\ pass\ benefit\ for\ landladies|vogue\ pass\ benefits\ for\ landladies|vogue\ pass\ benefit\ for\ tenants|vogue\ pass\ benefits\ for\ tenants|vogue\ pass\ benefit\ for\ renters|vogue\ pass\ benefits\ for\ renters|vogue\ pass\ benefit\ for\ homeowners|vogue\ pass\ benefits\ for\ homeowners|vogue\ pass\ benefit\ for\ residents|vogue\ pass\ benefits\ for\ residents|vogue\ pass\ benefit\ for\ occupants|vogue\ pass\ benefits\ for\ occupants|vogue\ pass\ benefit\ for\ dwellers|vogue\ pass\ benefits\ for\ dwellers|vogue\ pass\ benefit\ for\ lodgers|vogue\ pass\ benefits\ for\ lodgers|vogue\ pass\ benefit\ for\ boarders|vogue\ pass\ benefits\ for\ boarders|vogue\ pass\ benefit\ arena|vogue\ pass\ benefits\ arena|vogue\ pass\ benefit\ stadium|vogue\ pass\ benefits\ stadium|vogue\ pass\ benefit\ venue|vogue\ pass\ benefits\ venue|vogue\ pass\ benefit\ campus|vogue\ pass\ benefits\ campus|vogue\ pass\ benefit\ facility|vogue\ pass\ benefits\ facility|vogue\ pass\ benefit\ complex|vogue\ pass\ benefits\ complex|vogue\ pass\ benefit\ pavilion|vogue\ pass\ benefits\ pavilion|vogue\ pass\ benefit\ terrace|vogue\ pass\ benefits\ terrace|vogue\ pass\ benefit\ balcony|vogue\ pass\ benefits\ balcony|vogue\ pass\ benefit\ deck|vogue\ pass\ benefits\ deck|vogue\ pass\ benefit\ patio|vogue\ pass\ benefits\ patio|vogue\ pass\ benefit\ \$4500|vogue\ pass\ benefits\ \$4500|vogue\ pass\ benefit\ worth\ \$4500|vogue\ pass\ benefits\ worth\ \$4500|vogue\ pass\ benefit\ up\ to\ \$4500|vogue\ pass\ benefits\ up\ to\ \$4500|vogue\ pass\ benefit\ \$825|vogue\ pass\ benefits\ \$825|vogue\ pass\ benefit\ \$875|vogue\ pass\ benefits\ \$875|vogue\ pass\ benefit\ each\ quarter|vogue\ pass\ benefits\ each\ quarter|vogue\ pass\ benefit\ per\ quarter|vogue\ pass\ benefits\ per\ quarter|vogue\ pass\ benefit\ every\ semester|vogue\ pass\ benefits\ every\ semester|vogue\ pass\ benefit\ each\ semester|vogue\ pass\ benefits\ each\ semester|vogue\ pass\ benefit\ per\ semester|vogue\ pass\ benefits\ per\ semester|vogue\ pass\ benefit\ every\ trimester|vogue\ pass\ benefits\ every\ trimester|vogue\ pass\ benefit\^|vogue\ pass\ benefits\^|vogue\ pass\ benefit\#|vogue\ pass\ benefits\#|vogue\ pass\ benefit@|vogue\ pass\ benefits@|•vogue\ pass\ benefit|•vogue\ pass\ benefits|\*\ vogue\ pass\ benefit|\*\ vogue\ pass\ benefits|>\ vogue\ pass\ benefit|>\ vogue\ pass\ benefits|—\ vogue\ pass\ benefit|—\ vogue\ pass\ benefits|–\ vogue\ pass\ benefit|–\ vogue\ pass\ benefits|enjoy\ vogue\ pass\ benefit|enjoy\ vogue\ pass\ benefits|enjoy\ vogue\ pass\ benefit\ program|enjoy\ vogue\ pass\ benefits\ program|get\ vogue\ pass\ benefit|get\ vogue\ pass\ benefits|get\ vogue\ pass\ benefit\ program|get\ vogue\ pass\ benefits\ program|receive\ vogue\ pass\ benefit|receive\ vogue\ pass\ benefits|receive\ vogue\ pass\ benefit\ program|receive\ vogue\ pass\ benefits\ program|offering\ vogue\ pass\ benefit|offering\ vogue\ pass\ benefits|offering\ vogue\ pass\ benefit\ program|offering\ vogue\ pass\ benefits\ program|providing\ vogue\ pass\ benefit|providing\ vogue\ pass\ benefits|providing\ vogue\ pass\ benefit\ program|providing\ vogue\ pass\ benefits\ program|featuring\ vogue\ pass\ benefit|featuring\ vogue\ pass\ benefits|featuring\ vogue\ pass\ benefit\ program|featuring\ vogue\ pass\ benefits\ program|vogue\ pass\ benefit\ \&\ rewards|vogue\ pass\ benefits\ \&\ rewards|vogue\ pass\ benefit\ \+\ rewards|vogue\ pass\ benefits\ \+\ rewards|vogue\ pass\ benefit\ \&\ savings|vogue\ pass\ benefits\ \&\ savings|vogue\ pass\ benefit\ \+\ savings|vogue\ pass\ benefits\ \+\ savings|vogue\ pass\ benefit\ \&\ discounts|vogue\ pass\ benefits\ \&\ discounts|vogue\ pass\ benefit\ \+\ discounts|vogue\ pass\ benefits\ \+\ discounts|‹vogue\ pass\ benefit›|‹vogue\ pass\ benefits›|„vogue\ pass\ benefit“|„vogue\ pass\ benefits“|〈vogue\ pass\ benefit〉|〈vogue\ pass\ benefits〉|​vogue\ pass\ benefit|​vogue\ pass\ benefits|vogue\ pass\ benefit​|vogue\ pass\ benefits​|⁠vogue\ pass\ benefit|⁠vogue\ pass\ benefits|vogue\ pass\ benefit⁠|vogue\ pass\ benefits⁠|﻿vogue\ pass\ benefit|﻿vogue\ pass\ benefits|vogue\ pass\ benefit﻿|vogue\ pass\ benefits﻿|great\ vogue\ pass\ benefit|great\ vogue\ pass\ benefits|great\ vogue\ pass\ benefit\ program|discounted\ vogue\ pass\ benefit|discounted\ vogue\ pass\ benefits|discounted\ vogue\ pass\ benefit\ program|employer\-paid\ vogue\ pass\ benefit|employer\-paid\ vogue\ pass\ benefits|employer\-paid\ vogue\ pass\ benefit\ program|company\-paid\ vogue\ pass\ benefit|company\-paid\ vogue\ pass\ benefits|company\-paid\ vogue\ pass\ benefit\ program|exclusive\ vogue\ pass\ benefit|exclusive\ vogue\ pass\ benefits|exclusive\ vogue\ pass\ benefit\ program|premium\ vogue\ pass\ benefit|premium\ vogue\ pass\ benefits|premium\ vogue\ pass\ benefit\ program|vogue\ pass\ benefit\ after\ probation|vogue\ pass\ benefits\ after\ probation|vogue\ pass\ benefit\ for\ part\-time\ employees|vogue\ pass\ benefits\ for\ part\-time\ employees|vogue\ pass\ benefit\ for\ full\-time\ employees|vogue\ pass\ benefits\ for\ full\-time\ employees|vogue\ pass\ benefit\?\?|vogue\ pass\ benefits\?\?|vogue\ pass\ benefits!\?|vogue\ pass\ benefit\ for\ customers|vogue\ pass\ benefits\ for\ customers|vogue\ pass\ benefit\ for\ clients|vogue\ pass\ benefits\ for\ clients|vogue\ pass\ benefits\ for\ members|vogue\ pass\ benefit\ for\ subscribers|vogue\ pass\ benefits\ for\ subscribers|vogue\ pass\ benefit\ for\ patrons|vogue\ pass\ benefits\ for\ patrons|vogue\ pass\ benefit\ for\ shoppers|vogue\ pass\ benefits\ for\ shoppers|vogue\ pass\ benefit\ for\ buyers|vogue\ pass\ benefits\ for\ buyers|vogue\ pass\ benefit\ for\ users|vogue\ pass\ benefits\ for\ users|vogue\ pass\ benefit\ studio|vogue\ pass\ benefits\ studio|vogue\ pass\ benefit\ gymnasium|vogue\ pass\ benefits\ gymnasium|vogue\ pass\ benefit\ courtyard|vogue\ pass\ benefits\ courtyard|vogue\ pass\ benefit\ garden|vogue\ pass\ benefits\ garden|vogue\ pass\ benefit\ rooftop|vogue\ pass\ benefits\ rooftop|vogue\ pass\ benefit\ clubhouse|vogue\ pass\ benefits\ clubhouse|vogue\ pass\ benefit\ lodge|vogue\ pass\ benefits\ lodge|vogue\ pass\ benefit\ resort|vogue\ pass\ benefits\ resort|vogue\ pass\ benefit\ \$5000|vogue\ pass\ benefits\ \$5000|vogue\ pass\ benefit\ worth\ \$5000|vogue\ pass\ benefits\ worth\ \$5000|vogue\ pass\ benefit\ up\ to\ \$5000|vogue\ pass\ benefits\ up\ to\ \$5000|vogue\ pass\ benefit\ \$925|vogue\ pass\ benefits\ \$925|vogue\ pass\ benefit\ \$975|vogue\ pass\ benefits\ \$975|vogue\ pass\ benefit\ per\ annum|vogue\ pass\ benefits\ per\ annum|vogue\ pass\ benefit\ each\ trimester|vogue\ pass\ benefits\ each\ trimester|vogue\ pass\ benefit\ per\ trimester|vogue\ pass\ benefits\ per\ trimester|vogue\ pass\ benefit\ every\ academic\ year|vogue\ pass\ benefits\ every\ academic\ year|vogue\ pass\ benefit\ each\ academic\ year|vogue\ pass\ benefits\ each\ academic\ year|claim\ vogue\ pass\ benefit|claim\ vogue\ pass\ benefits|redeem\ vogue\ pass\ benefit|redeem\ vogue\ pass\ benefits|unlock\ vogue\ pass\ benefit|unlock\ vogue\ pass\ benefits|access\ vogue\ pass\ benefit|access\ vogue\ pass\ benefits|explore\ vogue\ pass\ benefit|explore\ vogue\ pass\ benefits|discover\ vogue\ pass\ benefit|discover\ vogue\ pass\ benefits|vogue\ pass\ benefit\ \&\ bonuses|vogue\ pass\ benefits\ \&\ bonuses|vogue\ pass\ benefit\ \+\ bonuses|vogue\ pass\ benefits\ \+\ bonuses|vogue\ pass\ benefit\ \&\ offers|vogue\ pass\ benefits\ \&\ offers|vogue\ pass\ benefit\ \+\ offers|vogue\ pass\ benefits\ \+\ offers|vogue\ pass\ benefit\ \&\ deals|vogue\ pass\ benefits\ \&\ deals|vogue\ pass\ benefit\ \+\ deals|vogue\ pass\ benefits\ \+\ deals|《vogue\ pass\ benefit》|《vogue\ pass\ benefits》|「vogue\ pass\ benefit」|「vogue\ pass\ benefits」|【vogue\ pass\ benefit】|【vogue\ pass\ benefits】|vogue\ pass\ benefit%|vogue\ pass\ benefits%|amazing\ vogue\ pass\ benefit|amazing\ vogue\ pass\ benefits|amazing\ vogue\ pass\ benefit\ program|wonderful\ vogue\ pass\ benefit|wonderful\ vogue\ pass\ benefits|wonderful\ vogue\ pass\ benefit\ program|outstanding\ vogue\ pass\ benefit|outstanding\ vogue\ pass\ benefits|outstanding\ vogue\ pass\ benefit\ program|exceptional\ vogue\ pass\ benefit|exceptional\ vogue\ pass\ benefits|exceptional\ vogue\ pass\ benefit\ program|special\ vogue\ pass\ benefit|special\ vogue\ pass\ benefits|special\ vogue\ pass\ benefit\ program|unique\ vogue\ pass\ benefit|unique\ vogue\ pass\ benefits|unique\ vogue\ pass\ benefit\ program|\$200\ vogue\ pass\ benefit|\$200\ vogue\ pass\ benefits|\$500\ vogue\ pass\ benefit|\$500\ vogue\ pass\ benefits|vogue\ pass\ benefit\ up\ to\ \$500|vogue\ pass\ benefits\ up\ to\ \$500|vogue\ pass\ benefit\ on\ fridays|vogue\ pass\ benefits\ on\ fridays|vogue\ pass\ benefit\ on\ weekends|vogue\ pass\ benefits\ on\ weekends|vogue\ pass\ benefit\ every\ friday|vogue\ pass\ benefit\ each\ friday|vogue\ pass\ benefit\ for\ athletes|vogue\ pass\ benefits\ for\ athletes|vogue\ pass\ benefit\ for\ players|vogue\ pass\ benefits\ for\ players|vogue\ pass\ benefit\ for\ coaches|vogue\ pass\ benefits\ for\ coaches|vogue\ pass\ benefit\ for\ referees|vogue\ pass\ benefits\ for\ referees|vogue\ pass\ benefit\ for\ spectators|vogue\ pass\ benefits\ for\ spectators|vogue\ pass\ benefit\ for\ fans|vogue\ pass\ benefits\ for\ fans|vogue\ pass\ benefit\ for\ supporters|vogue\ pass\ benefits\ for\ supporters|vogue\ pass\ benefit\ field|vogue\ pass\ benefits\ field|vogue\ pass\ benefit\ court|vogue\ pass\ benefits\ court|vogue\ pass\ benefit\ pitch|vogue\ pass\ benefits\ pitch|vogue\ pass\ benefit\ rink|vogue\ pass\ benefits\ rink|vogue\ pass\ benefit\ pool|vogue\ pass\ benefits\ pool|vogue\ pass\ benefit\ track|vogue\ pass\ benefits\ track|vogue\ pass\ benefit\ trail|vogue\ pass\ benefits\ trail|vogue\ pass\ benefit\ beach|vogue\ pass\ benefits\ beach|vogue\ pass\ benefit\ \$5500|vogue\ pass\ benefits\ \$5500|vogue\ pass\ benefit\ worth\ \$5500|vogue\ pass\ benefits\ worth\ \$5500|vogue\ pass\ benefit\ up\ to\ \$5500|vogue\ pass\ benefits\ up\ to\ \$5500|vogue\ pass\ benefit\ \$1025|vogue\ pass\ benefits\ \$1025|vogue\ pass\ benefit\ \$1075|vogue\ pass\ benefits\ \$1075|vogue\ pass\ benefit\ each\ season|vogue\ pass\ benefits\ each\ season|vogue\ pass\ benefit\ per\ season|vogue\ pass\ benefits\ per\ season|vogue\ pass\ benefit\ every\ term|vogue\ pass\ benefits\ every\ term|vogue\ pass\ benefit\ each\ term|vogue\ pass\ benefits\ each\ term|vogue\ pass\ benefit\ per\ term|vogue\ pass\ benefits\ per\ term|join\ vogue\ pass\ benefit|join\ vogue\ pass\ benefits|try\ vogue\ pass\ benefit|try\ vogue\ pass\ benefits|book\ vogue\ pass\ benefit|book\ vogue\ pass\ benefits|reserve\ vogue\ pass\ benefit|reserve\ vogue\ pass\ benefits|schedule\ vogue\ pass\ benefit|schedule\ vogue\ pass\ benefits|attend\ vogue\ pass\ benefit|attend\ vogue\ pass\ benefits|vogue\ pass\ benefit\ \&\ prizes|vogue\ pass\ benefits\ \&\ prizes|vogue\ pass\ benefit\ \+\ prizes|vogue\ pass\ benefits\ \+\ prizes|vogue\ pass\ benefit\ \&\ gifts|vogue\ pass\ benefits\ \&\ gifts|vogue\ pass\ benefit\ \+\ gifts|vogue\ pass\ benefits\ \+\ gifts|vogue\ pass\ benefit\ \&\ treats|vogue\ pass\ benefits\ \&\ treats|vogue\ pass\ benefit\ \+\ treats|vogue\ pass\ benefits\ \+\ treats|〔vogue\ pass\ benefit〕|〔vogue\ pass\ benefits〕|『vogue\ pass\ benefit』|『vogue\ pass\ benefits』|vogue\ pass\ benefit_|vogue\ pass\ benefits_|vogue\ pass\ benefit>|vogue\ pass\ benefits>|our\ weekly\ vogue\ pass\ benefit|our\ weekly\ vogue\ pass\ benefits|our\ monthly\ vogue\ pass\ benefit|our\ monthly\ vogue\ pass\ benefits|vogue\ pass\ benefits\ of\ \$75|weekly\ vogue\ pass\ benefits\ package|vogue\ pass\ benefit\ for\ casual\ staff|vogue\ pass\ benefits\ for\ casual\ staff|vogue\ pass\ benefit\ for\ agency\ staff|vogue\ pass\ benefits\ for\ agency\ staff|vogue\ pass\ benefit\ for\ associates|vogue\ pass\ benefits\ for\ associates|vogue\ pass\ benefit\ for\ consultants|vogue\ pass\ benefits\ for\ consultants|vogue\ pass\ benefit\ for\ bar\ staff|vogue\ pass\ benefits\ for\ bar\ staff|vogue\ pass\ benefit\ for\ leadership|vogue\ pass\ benefits\ for\ leadership|vogue\ pass\ benefit\ for\ supervisors|vogue\ pass\ benefits\ for\ supervisors|vogue\ pass\ benefit\ of\ 200\ dollars|vogue\ pass\ benefits\ of\ 200\ dollars|vogue\ pass\ benefit\ for\ employees\ only|vogue\ pass\ benefits\ for\ employees\ only|vogue\ pass\ benefit\ up\ to\ \$50|vogue\ pass\ benefits\ up\ to\ \$50|vogue\ pass\ benefit\ \$50|vogue\ pass\ benefits\ \$50|vogue\ pass\ benefit\ \-\ free|vogue\ pass\ benefits\ \-\ free|vogue\ pass\ benefit\ starting\ now|vogue\ pass\ benefits\ starting\ now|unlimited\ vogue\ pass\ benefit|unlimited\ vogue\ pass\ benefits|unlimited\ vogue\ pass\ benefit\ program|full\ vogue\ pass\ benefit|full\ vogue\ pass\ benefits|full\ vogue\ pass\ benefit\ program|comprehensive\ vogue\ pass\ benefit|comprehensive\ vogue\ pass\ benefits|comprehensive\ vogue\ pass\ benefit\ program|onsite\ vogue\ pass\ benefit|onsite\ vogue\ pass\ benefits|onsite\ vogue\ pass\ benefit\ program|on\-site\ vogue\ pass\ benefit|on\-site\ vogue\ pass\ benefits|on\-site\ vogue\ pass\ benefit\ program|vogue\ pass\ benefit\ programme|vogue\ pass\ benefits\ programme|vogue\ pass\ benefit\ programmes|vogue\ pass\ benefit\ \(annual\)|vogue\ pass\ benefits\ \(annual\)|vogue\ pass\ benefit\ covered|vogue\ pass\ benefits\ covered|vogue\ pass\ benefit\ upon\ joining|vogue\ pass\ benefits\ upon\ joining|vogue\ pass\ benefit\ on\ joining|vogue\ pass\ benefit\ when\ you\ join|vogue\ pass\ benefit\ program:|vogue\ pass\ benefit\ program\?|vogue\ pass\ benefits\ program:|\*\*vogue\ pass\ benefit\ program\*\*|\*vogue\ pass\ benefit\ program\*|vogue\ pass\ benefit\ deals|vogue\ pass\ benefit\ offers|vogue\ pass\ benefits\ deals|vogue\ pass\ benefits\ offers|vogue\ pass\ benefit\ included\?|vogue\ pass\ benefits\ included\?|vogue\ passes\ benefit|vogue\ passes\ benefits|vogue\ pass\ benefit\ guaranteed|vogue\ pass\ benefits\ guaranteed|vogue\ pass\ benefit\ on\ us|vogue\ pass\ benefits\ on\ us|vogue\ pass\ benefit\ too|vogue\ pass\ benefits\ too|vogue\ pass\ benefit\ in\ pay|vogue\ pass\ benefits\ in\ pay|vogue\ pass\ benefit\ \(level\ 2\)|vogue\ pass\ benefits\ \(level\ 2\)|vogue\ pass\ benefit\ level\ 2|vogue\ pass\ benefits\ level\ 2|vogue\ pass\ benefit\ \(level\ 3\)|vogue\ pass\ benefit\ level\ 3|vogue\ pass\ benefit\ \(optional\)|vogue\ pass\ benefits\ \(optional\)|vogue\ pass\ benefit\ \(voluntary\)|vogue\ pass\ benefits\ \(voluntary\)|vogue\ pass\ benefit\ \(elective\)|vogue\ pass\ benefits\ \(elective\)|vogue\ pass\ benefit\ \(extra\)|vogue\ pass\ benefits\ \(extra\)|vogue\ pass\ benefit\ \(bonus\)|vogue\ pass\ benefits\ \(bonus\)|vogue\ pass\ benefit\ \(additional\)|vogue\ pass\ benefits\ \(additional\)|vogue\ pass\ benefit\ \(available\)|vogue\ pass\ benefits\ \(available\)|vogue\ pass\ benefit\ \(offered\)|vogue\ pass\ benefits\ \(offered\)|vogue\ pass\ benefit\ \(provided\)|vogue\ pass\ benefits\ \(provided\)|vogue\ pass\ benefit\ \(complimentary\)|vogue\ pass\ benefits\ \(complimentary\)|vogue\ pass\ benefit\ \(free\ of\ charge\)|vogue\ pass\ benefits\ \(free\ of\ charge\)|vogue\ pass\ benefit\ \(at\ no\ cost\)|vogue\ pass\ benefits\ \(at\ no\ cost\)|vogue\ pass\ benefit\ \(where\ applicable\)|vogue\ pass\ benefits\ \(where\ applicable\)|vogue\ pass\ benefit\ \(subject\ to\ availability\)|vogue\ pass\ benefits\ \(subject\ to\ availability\)|vogue\ pass\ benefit\ \(terms\ apply\)|vogue\ pass\ benefits\ \(terms\ apply\)|vogue\ pass\ benefit\ optional|vogue\ pass\ benefits\ optional|optional\ vogue\ pass\ benefit|optional\ vogue\ pass\ benefits|vogue\ pass\ optional\ benefit|vogue\ pass\ optional\ benefits|vogue\ pass\ benefit\ as\ an\ extra|vogue\ pass\ benefits\ as\ an\ extra|vogue\ pass\ benefit\ as\ a\ bonus|vogue\ pass\ benefits\ as\ a\ bonus|vogue\ pass\ benefit\ where\ applicable|vogue\ pass\ benefits\ where\ applicable|vogue\ pass\ benefit\ subject\ to\ availability|vogue\ pass\ benefits\ subject\ to\ availability|vogue\ pass\ benefit\ terms\ apply|vogue\ pass\ benefits\ terms\ apply|vogue\ pass\ benefit\ at\ no\ extra\ cost|vogue\ pass\ benefits\ at\ no\ extra\ cost|vogue\ pass\ benefit\ free\ of\ charge|vogue\ pass\ benefits\ free\ of\ charge|vogue\ pass\ benefit\ at\ no\ charge|vogue\ pass\ benefits\ at\ no\ charge|vogue\ pass\ benefit\ as\ part\ of\ compensation|vogue\ pass\ benefits\ as\ part\ of\ compensation|vogue\ pass\ benefit\ available\ now|vogue\ pass\ benefits\ available\ now|vogue\ pass\ benefit\ to\ employees|vogue\ pass\ benefits\ to\ employees|vogue\ pass\ benefit\ offering|vogue\ pass\ benefits\ offering|vogue\ pass\ benefit\ as\ well|vogue\ pass\ benefits\ as\ well|vogue\ pass\ benefit\ daily|vogue\ pass\ benefits\ daily|vogue\ pass\ benefit\ at\ work|vogue\ pass\ benefits\ at\ work|vogue\ pass\ benefit\ on\ site|vogue\ pass\ benefits\ on\ site|vogue\ pass\ benefit\ program\ at\ work|vogue\ pass\ benefit\ program\ on\ site|vogue\ pass\ benefit—included|vogue\ pass\ benefits—included|vogue\ pass\ benefit\ \&\ program|vogue\ pass\ benefits\ \&\ program|vogue\ pass\ benefit\ \(no\ cost\)|vogue\ pass\ benefits\ \(no\ cost\)|vogue\ pass\ benefit\ for\ the\ season|vogue\ pass\ benefits\ for\ the\ season|vogue\ pass\ benefit\ annual|vogue\ pass\ benefits\ annual|eligible\ for\ vogue\ pass\ benefit|eligible\ for\ vogue\ pass\ benefits|vogue\ pass\ benefit\ eligible|vogue\ pass\ benefits\ eligible|free\ vogue\ pass\ benefit\ \(optional\)|free\ vogue\ pass\ benefits\ \(optional\)|vogue\ pass\ benefit\ \(perk\)|vogue\ pass\ benefits\ \(perk\)|vogue\ pass\ benefit\ \(yearly\)|vogue\ pass\ benefits\ \(yearly\)|vogue\ pass\ benefit\ \(seasonal\)|vogue\ pass\ benefits\ \(seasonal\)|vogue\ pass\ benefit\ \(unlimited\)|vogue\ pass\ benefits\ \(unlimited\)|vogue\ pass\ benefit\ \(for\ all\)|vogue\ pass\ benefits\ \(for\ all\)|vogue\ pass\ benefit\ \(season\)|vogue\ pass\ benefits\ \(season\)|vogue\ pass\ benefit\ for\ cousin|vogue\ pass\ benefits\ for\ cousin|vogue\ pass\ benefit\ for\ son|vogue\ pass\ benefits\ for\ son|vogue\ pass\ benefit\ for\ daughter|vogue\ pass\ benefits\ for\ daughter|vogue\ pass\ benefit\ for\ brother|vogue\ pass\ benefits\ for\ brother|vogue\ pass\ benefit\ for\ sister|vogue\ pass\ benefits\ for\ sister|vogue\ pass\ benefit\ for\ husband|vogue\ pass\ benefits\ for\ husband|vogue\ pass\ benefit\ for\ wife|vogue\ pass\ benefits\ for\ wife|vogue\ pass\ benefit\ for\ niece|vogue\ pass\ benefits\ for\ niece|vogue\ pass\ benefit\ for\ nephew|vogue\ pass\ benefits\ for\ nephew|vogue\ pass\ benefit\ for\ uncle|vogue\ pass\ benefits\ for\ uncle|vogue\ pass\ benefit\ for\ aunt|vogue\ pass\ benefits\ for\ aunt|vogue\ pass\ benefit\ for\ grandchild|vogue\ pass\ benefits\ for\ grandchild|vogue\ pass\ benefit\ for\ sibling|vogue\ pass\ benefits\ for\ sibling|vogue\ pass\ benefit\ for\ parent|vogue\ pass\ benefits\ for\ parent|vogue\ pass\ benefit\ for\ mother|vogue\ pass\ benefits\ for\ mother|vogue\ pass\ benefit\ for\ father|vogue\ pass\ benefits\ for\ father|vogue\ pass\ benefit\ for\ child|vogue\ pass\ benefits\ for\ child|vogue\ pass\ benefit\ for\ spouse|vogue\ pass\ benefits\ for\ spouse|vogue\ pass\ benefit\ for\ partner|vogue\ pass\ benefits\ for\ partner|vogue\ pass\ benefit\ for\ dependent|vogue\ pass\ benefits\ for\ dependent|vogue\ pass\ benefit\ for\ retiree|vogue\ pass\ benefits\ for\ retiree|vogue\ pass\ benefit\ for\ veteran|vogue\ pass\ benefits\ for\ veteran|vogue\ pass\ benefit\ for\ senior|vogue\ pass\ benefits\ for\ senior|vogue\ pass\ benefit\ for\ grandparent|vogue\ pass\ benefits\ for\ grandparent|vogue\ pass\ benefit\ for\ toddler|vogue\ pass\ benefits\ for\ toddler|vogue\ pass\ benefit\ for\ infant|vogue\ pass\ benefits\ for\ infant|vogue\ pass\ benefit\ for\ baby|vogue\ pass\ benefits\ for\ baby|vogue\ pass\ benefit\ for\ teen|vogue\ pass\ benefits\ for\ teen|vogue\ pass\ benefit\ for\ teenager|vogue\ pass\ benefits\ for\ teenager|vogue\ pass\ benefit\ for\ adult|vogue\ pass\ benefits\ for\ adult|vogue\ pass\ benefit\ for\ woman|vogue\ pass\ benefits\ for\ woman|vogue\ pass\ benefit\ for\ man|vogue\ pass\ benefits\ for\ man|vogue\ pass\ benefit\ for\ girl|vogue\ pass\ benefits\ for\ girl|vogue\ pass\ benefit\ for\ boy|vogue\ pass\ benefits\ for\ boy|vogue\ pass\ benefit\ for\ your\ family|vogue\ pass\ benefits\ for\ your\ family|vogue\ pass\ benefit\ for\ family|vogue\ pass\ benefits\ for\ family|vogue\ pass\ benefit\ for\ your\ friends|vogue\ pass\ benefits\ for\ your\ friends|vogue\ pass\ benefit\ program\ included|vogue\ pass\ benefits\ program\ included|vogue\ pass\ benefit\ package\ included|vogue\ pass\ benefits\ package\ included|vogue\ pass\ benefit\ plan\ included|vogue\ pass\ benefits\ plan\ included|vogue\ pass\ benefit\ for\ coworkers|vogue\ pass\ benefits\ for\ coworkers|vogue\ pass\ benefit\ for\ co\-workers|vogue\ pass\ benefits\ for\ co\-workers|vogue\ pass\ benefit\ for\ coworker|vogue\ pass\ benefits\ for\ coworker|vogue\ pass\ benefit\ tomorrow|vogue\ pass\ benefits\ tomorrow|vogue\ pass\ benefit\ forever|vogue\ pass\ benefits\ forever|vogue\ pass\ benefit\ plus|vogue\ pass\ benefits\ plus|vogue\ pass\ benefit\ tonight|vogue\ pass\ benefits\ tonight|vogue\ pass\ benefit\ always|vogue\ pass\ benefits\ always|vogue\ pass\ benefit\ gym|vogue\ pass\ benefits\ gym|vogue\ pass\ benefit\ \(gym\)|vogue\ pass\ benefits\ \(gym\)|vogue\ pass\ benefit\ for\ friend|vogue\ pass\ benefits\ for\ friend|vogue\ pass\ benefit\ for\ friends|vogue\ pass\ benefits\ for\ friends|vogue\ pass\ benefit\ for\ grandma|vogue\ pass\ benefits\ for\ grandma|vogue\ pass\ benefit\ for\ grandpa|vogue\ pass\ benefits\ for\ grandpa|vogue\ pass\ benefit\ for\ roommate|vogue\ pass\ benefits\ for\ roommate|vogue\ pass\ benefit\ for\ boyfriend|vogue\ pass\ benefits\ for\ boyfriend|vogue\ pass\ benefit\ for\ girlfriend|vogue\ pass\ benefits\ for\ girlfriend|vogue\ pass\ benefit\ of\ \$650|vogue\ pass\ benefits\ of\ \$650|vogue\ pass\ benefit\ worth\ \$650|vogue\ pass\ benefits\ worth\ \$650|vogue\ pass\ benefit\ up\ to\ \$650|vogue\ pass\ benefits\ up\ to\ \$650|vogue\ pass\ benefit\ \$650|vogue\ pass\ benefits\ \$650|vogue\ pass\ benefit\ of\ \$750|vogue\ pass\ benefits\ of\ \$750|vogue\ pass\ benefit\ worth\ \$750|vogue\ pass\ benefits\ worth\ \$750|vogue\ pass\ benefit\ up\ to\ \$750|vogue\ pass\ benefits\ up\ to\ \$750|vogue\ pass\ benefit\ \$750|vogue\ pass\ benefits\ \$750|vogue\ pass\ benefit\ of\ \$850|vogue\ pass\ benefits\ of\ \$850|vogue\ pass\ benefit\ worth\ \$850|vogue\ pass\ benefits\ worth\ \$850|vogue\ pass\ benefit\ up\ to\ \$850|vogue\ pass\ benefits\ up\ to\ \$850|vogue\ pass\ benefit\ \$850|vogue\ pass\ benefits\ \$850|vogue\ pass\ benefit\ \(pool\)|vogue\ pass\ benefits\ \(pool\)|vogue\ pass\ benefit\ \(court\)|vogue\ pass\ benefits\ \(court\)|vogue\ pass\ benefit\ \(field\)|vogue\ pass\ benefits\ \(field\)|vogue\ pass\ benefit\ \(track\)|vogue\ pass\ benefits\ \(track\)|vogue\ pass\ benefit\ \(rink\)|vogue\ pass\ benefits\ \(rink\)|vogue\ pass\ benefit\ \(studio\)|vogue\ pass\ benefits\ \(studio\)|vogue\ pass\ benefit"|vogue\ pass\ benefits"|vogue\ pass\ benefit'|vogue\ pass\ benefits'|vogue\ pass\ benefit\]|vogue\ pass\ benefits\]|vogue\ pass\ benefit\}|vogue\ pass\ benefits\}|vogue\ pass\ benefit”|vogue\ pass\ benefits”|vogue\ pass\ benefit’|vogue\ pass\ benefits’|vogue\ pass\ benefit»|vogue\ pass\ benefits»|employer\ vogue\ pass\ benefit|employer\ vogue\ pass\ benefits|vogue\ pass\ benefit\ paid|vogue\ pass\ benefits\ paid|vogue\ pass\ benefit\ quarterly|vogue\ pass\ benefits\ quarterly|vogue\ pass\ benefit\ 2x\ a\ month|vogue\ pass\ benefits\ 2x\ a\ month|vogue\ pass\ benefit\ 2x\ per\ month|vogue\ pass\ benefits\ 2x\ per\ month|vogue\ pass\ benefit\ 2x\ monthly|vogue\ pass\ benefits\ 2x\ monthly|\-\ vogue\ pass\ benefit|\-\ vogue\ pass\ benefits|•\ vogue\ pass\ benefit|•\ vogue\ pass\ benefits|·\ vogue\ pass\ benefit|·\ vogue\ pass\ benefits|vogue\ pass\ benefit\ —|vogue\ pass\ benefits\ —|vogue\ pass\ benefit\ •|vogue\ pass\ benefits\ •|vogue\ pass\ benefit\ \(sauna\)|vogue\ pass\ benefits\ \(sauna\)|vogue\ pass\ benefit\ \(spa\)|vogue\ pass\ benefits\ \(spa\)|vogue\ pass\ benefit\ sauna|vogue\ pass\ benefits\ sauna|vogue\ pass\ benefit\ spa|vogue\ pass\ benefits\ spa|vogue\ pass\ benefit\ for\ pets|vogue\ pass\ benefits\ for\ pets|vogue\ pass\ benefit\ for\ pet|vogue\ pass\ benefits\ for\ pet|vogue\ pass\ benefit\ plus\ perks|vogue\ pass\ benefits\ plus\ perks|vogue\ pass\ benefit\ plus\ benefits|vogue\ pass\ benefits\ plus\ benefits|vogue\ pass\ benefit\ plus\ extras|vogue\ pass\ benefits\ plus\ extras|vogue\ pass\ benefit\ plus\ rewards|vogue\ pass\ benefits\ plus\ rewards|vogue\ pass\ benefit\ plus\ bonuses|vogue\ pass\ benefits\ plus\ bonuses|vogue\ pass\ benefit\ of\ \$450|vogue\ pass\ benefits\ of\ \$450|vogue\ pass\ benefit\ worth\ \$450|vogue\ pass\ benefits\ worth\ \$450|vogue\ pass\ benefit\ up\ to\ \$450|vogue\ pass\ benefits\ up\ to\ \$450|vogue\ pass\ benefit\ \$450|vogue\ pass\ benefits\ \$450|vogue\ pass\ benefit\ of\ \$550|vogue\ pass\ benefits\ of\ \$550|vogue\ pass\ benefit\ worth\ \$550|vogue\ pass\ benefits\ worth\ \$550|vogue\ pass\ benefit\ up\ to\ \$550|vogue\ pass\ benefits\ up\ to\ \$550|vogue\ pass\ benefit\ \$550|vogue\ pass\ benefits\ \$550|vogue\ pass\ benefit\ of\ \$350|vogue\ pass\ benefits\ of\ \$350|vogue\ pass\ benefit\ worth\ \$350|vogue\ pass\ benefits\ worth\ \$350|vogue\ pass\ benefit\ up\ to\ \$350|vogue\ pass\ benefits\ up\ to\ \$350|vogue\ pass\ benefit\ \$350|vogue\ pass\ benefits\ \$350|\$350\ vogue\ pass\ benefit|\$350\ vogue\ pass\ benefits|up\ to\ \$350\ vogue\ pass\ benefit|up\ to\ \$350\ vogue\ pass\ benefits|vogue\ pass\ benefit\ of\ \$1050|vogue\ pass\ benefits\ of\ \$1050|vogue\ pass\ benefit\ worth\ \$1050|vogue\ pass\ benefits\ worth\ \$1050|vogue\ pass\ benefit\ up\ to\ \$1050|vogue\ pass\ benefits\ up\ to\ \$1050|vogue\ pass\ benefit\ \$1050|vogue\ pass\ benefits\ \$1050|\$1050\ vogue\ pass\ benefit|\$1050\ vogue\ pass\ benefits|up\ to\ \$1050\ vogue\ pass\ benefit|up\ to\ \$1050\ vogue\ pass\ benefits|vogue\ pass\ benefit\ for\ dogs|vogue\ pass\ benefits\ for\ dogs|vogue\ pass\ benefit\ for\ cats|vogue\ pass\ benefits\ for\ cats|vogue\ pass\ benefit\ for\ pet\ owners|vogue\ pass\ benefits\ for\ pet\ owners|vogue\ pass\ benefit\ \(dogs\)|vogue\ pass\ benefits\ \(dogs\)|vogue\ pass\ benefit\ \(cats\)|vogue\ pass\ benefits\ \(cats\)|vogue\ pass\ benefit\ 3x\ a\ month|vogue\ pass\ benefits\ 3x\ a\ month|vogue\ pass\ benefit\ 3x\ per\ month|vogue\ pass\ benefits\ 3x\ per\ month|vogue\ pass\ benefit\ 3x\ monthly|vogue\ pass\ benefits\ 3x\ monthly|vogue\ pass\ benefit\ twice\ per\ month|vogue\ pass\ benefits\ twice\ per\ month|vogue\ pass\ benefit\ once\ per\ month|vogue\ pass\ benefits\ once\ per\ month|vogue\ pass\ benefit\ for\ teams|vogue\ pass\ benefits\ for\ teams|vogue\ pass\ benefit\ for\ the\ teams|vogue\ pass\ benefits\ for\ the\ teams|vogue\ pass\ benefit\ payment|vogue\ pass\ benefits\ payment|vogue\ pass\ benefit\ payments|vogue\ pass\ benefits\ payments|vogue\ pass\ benefit\ contribution|vogue\ pass\ benefits\ contribution|vogue\ pass\ benefit\ contributions|vogue\ pass\ benefits\ contributions|vogue\ pass\ benefit\ program\ \$400|vogue\ pass\ benefits\ program\ \$400|vogue\ pass\ benefit\ package\ \$400|vogue\ pass\ benefits\ package\ \$400|vogue\ pass\ benefit\ plan\ \$400|vogue\ pass\ benefits\ plan\ \$400|vogue\ pass\ benefit\ program\ worth\ \$400|vogue\ pass\ benefits\ program\ worth\ \$400|vogue\ pass\ benefit\ package\ worth\ \$400|vogue\ pass\ benefits\ package\ worth\ \$400|free\ vogue\ pass\ benefit\ \$400|free\ vogue\ pass\ benefits\ \$400|vogue\ pass\ benefit\ for\ staff\?|vogue\ pass\ benefits\ for\ staff\?|vogue\ pass\ benefit\ for\ employees\?|vogue\ pass\ benefits\ for\ employees\?|vogue\ pass\ benefit\ for\ staff:|vogue\ pass\ benefits\ for\ staff:|vogue\ pass\ benefit\ for\ employees:|vogue\ pass\ benefits\ for\ employees:|vogue\ pass\ benefit\ for\ team\?|vogue\ pass\ benefits\ for\ team\?|vogue\ pass\ benefit\ for\ teams\?|vogue\ pass\ benefits\ for\ teams\?|vogue\ pass\ benefits\ for\ directors|vogue\ pass\ benefits\ on\ joining|the\ vogue\ pass\ benefits\ for\ employees|vogue\ pass\ benefits\ package\ provided|vogue\ pass\ benefits\ for\ gig\ workers|vogue\ pass\ benefits\ worth\ \$200|vogue\ pass\ benefits\ program\ on\ site|vogue\ pass\ benefit\ \$250|vogue\ pass\ benefit\ for\ ferrets|vogue\ pass\ benefits\ for\ ferrets|vogue\ pass\ benefit\ administration|vogue\ pass\ benefits\ administration|vogue\ pass\ benefit\ provided\ monthly|vogue\ pass\ benefits\ provided\ monthly|vogue\ pass\ benefits\ for\ nurses|vogue\ pass\ benefits\ for\ drivers|vogue\ pass\ benefit\ for\ all\ nurses|vogue\ pass\ benefits\ for\ all\ nurses|vogue\ pass\ benefit\ of\ \$12345|vogue\ pass\ benefits\ of\ \$12345|vogue\ pass\ benefit\ worth\ \$12345|vogue\ pass\ benefits\ worth\ \$12345|vogue\ pass\ benefit\ up\ to\ \$12345|vogue\ pass\ benefits\ up\ to\ \$12345|vogue\ pass\ benefit\ \$12345|vogue\ pass\ benefits\ \$12345|\$12345\ vogue\ pass\ benefit|\$12345\ vogue\ pass\ benefits|up\ to\ \$12345\ vogue\ pass\ benefit|up\ to\ \$12345\ vogue\ pass\ benefits|a\ vogue\-pass\-benefits|a\ vogue\-pass\-benefit\ program|a\ vogue\-pass\-benefits\ program|a\ vogue\-pass\-benefit\ plan|a\ vogue\-pass\-benefits\ plan|a\ vogue\-pass\-benefit\ package|a\ vogue\-pass\-benefits\ package|the\ vogue\-pass\-benefit\ program|the\ vogue\-pass\-benefits\ program|the\ vogue\-pass\-benefit\ plan|the\ vogue\-pass\-benefits\ plan|the\ vogue\-pass\-benefit\ package|the\ vogue\-pass\-benefits\ package|complimentary\ vogue\ pass\ benefit\ for\ volunteers|complimentary\ vogue\ pass\ benefits\ for\ volunteers|complimentary\ vogue\ pass\ benefit\ for\ dependents|complimentary\ vogue\ pass\ benefits\ for\ dependents|complimentary\ vogue\ pass\ benefit\ for\ staff|complimentary\ vogue\ pass\ benefits\ for\ staff|complimentary\ vogue\ pass\ benefit\ for\ employees|complimentary\ vogue\ pass\ benefits\ for\ employees|complimentary\ vogue\-pass\-benefit|complimentary\ vogue\-pass\-benefits|yearly\ vogue\ pass\ benefit\ for\ volunteers|yearly\ vogue\ pass\ benefits\ for\ volunteers|yearly\ vogue\ pass\ benefit\ for\ dependents|yearly\ vogue\ pass\ benefits\ for\ dependents|yearly\ vogue\ pass\ benefit\ for\ staff|yearly\ vogue\ pass\ benefits\ for\ staff|yearly\ vogue\ pass\ benefit\ for\ employees|yearly\ vogue\ pass\ benefits\ for\ employees|yearly\ vogue\-pass\-benefit|yearly\ vogue\-pass\-benefits|vogue\ pass\ benefit\ for\ all\ volunteers|vogue\ pass\ benefits\ for\ all\ volunteers|vogue\ pass\ benefit\ for\ all\ dependents|vogue\ pass\ benefits\ for\ all\ dependents|vogue\ pass\ benefit\ program\ for\ volunteers|vogue\ pass\ benefits\ program\ for\ volunteers|vogue\ pass\ benefit\ program\ for\ dependents|vogue\ pass\ benefits\ program\ for\ dependents|vogue\ pass\ benefit\ plan\ for\ volunteers|vogue\ pass\ benefits\ plan\ for\ volunteers|vogue\ pass\ benefit\ plan\ for\ dependents|vogue\ pass\ benefits\ plan\ for\ dependents|the\ vogue\ pass\-benefit|free\ vogue\-pass\-benefit|free\ vogue\-pass\-benefits|monthly\ vogue\-pass\-benefit|monthly\ vogue\-pass\-benefits|our\ vogue\-pass\-benefit|our\ vogue\-pass\-benefits|your\ vogue\-pass\-benefit|your\ vogue\-pass\-benefits|with\ vogue\-pass\-benefit|with\ vogue\-pass\-benefits|includes\ vogue\-pass\-benefit|includes\ vogue\-pass\-benefits|includes\ a\ vogue\-pass\-benefit|includes\ a\ vogue\-pass\-benefits|includes\ the\ vogue\-pass\-benefit|includes\ the\ vogue\-pass\-benefits|with\ a\ vogue\-pass\-benefit|with\ a\ vogue\-pass\-benefits|with\ the\ vogue\-pass\-benefit|with\ the\ vogue\-pass\-benefits|free\ vogue\ pass\-benefit|free\ vogue\ pass\-benefits|monthly\ vogue\ pass\-benefit|monthly\ vogue\ pass\-benefits|our\ vogue\ pass\-benefit|our\ vogue\ pass\-benefits|vogue\-pass\-benefit\ program|vogue\-pass\-benefits\ program|free\ vogue\-pass\-benefit\ program|monthly\ vogue\-pass\-benefit\ program|vogue\-pass\-benefit\ plan|vogue\-pass\-benefits\ plan|free\ vogue\-pass\-benefit\ plan|monthly\ vogue\-pass\-benefit\ plan|vogue\-pass\-benefit\ package|vogue\-pass\-benefits\ package|free\ vogue\-pass\-benefit\ package|monthly\ vogue\-pass\-benefit\ package|\(vogue\-pass\-benefit\)|\(vogue\-pass\-benefits\)|\(vogue\ pass\ benefits\)|\(vogue\-pass\ benefit\)|\(vogue\-pass\ benefits\)|vogue\-pass\-benefit\.\.\.|vogue\-pass\-benefits\.\.\.|excellent\ vogue\ pass\ benefit|excellent\ vogue\ pass\ benefits|excellent\ vogue\-pass\-benefit|excellent\ vogue\-pass\-benefits|generous\ vogue\-pass\-benefit|generous\ vogue\-pass\-benefits|a\ generous\ vogue\ pass\ benefit|a\ generous\ vogue\ pass\ benefits|a\ generous\ vogue\-pass\-benefit|a\ generous\ vogue\-pass\-benefits|the\ generous\ vogue\ pass\ benefit|the\ generous\ vogue\ pass\ benefits|the\ generous\ vogue\-pass\-benefit|the\ generous\ vogue\-pass\-benefits|great\ vogue\-pass\-benefit|great\ vogue\-pass\-benefits|fantastic\ vogue\ pass\ benefit|fantastic\ vogue\ pass\ benefits|fantastic\ vogue\-pass\-benefit|fantastic\ vogue\-pass\-benefits|amazing\ vogue\-pass\-benefit|amazing\ vogue\-pass\-benefits|superb\ vogue\ pass\ benefit|superb\ vogue\ pass\ benefits|superb\ vogue\-pass\-benefit|superb\ vogue\-pass\-benefits|outstanding\ vogue\-pass\-benefit|outstanding\ vogue\-pass\-benefits|incredible\ vogue\ pass\ benefit|incredible\ vogue\ pass\ benefits|incredible\ vogue\-pass\-benefit|incredible\ vogue\-pass\-benefits|vogue\ pass\ benefit\ provided\ to\ staff|vogue\ pass\ benefits\ provided\ to\ staff|vogue\ pass\ benefit\ provided\ to\ employees|vogue\ pass\ benefits\ provided\ to\ employees|vogue\ pass\ benefit\ provided\ to\ all\ staff|vogue\ pass\ benefits\ provided\ to\ all\ staff|vogue\ pass\ benefit\ provided\ to\ all\ employees|vogue\ pass\ benefits\ provided\ to\ all\ employees|vogue\ pass\ benefit\ on\ offer|vogue\ pass\ benefits\ on\ offer|vogue\ pass\ benefit\ after\ 30\ days|vogue\ pass\ benefits\ after\ 30\ days|vogue\ pass\ benefit\ after\ 60\ days|vogue\ pass\ benefits\ after\ 60\ days|vogue\ pass\ benefit\ after\ 90\ days|vogue\ pass\ benefits\ after\ 90\ days|vogue\ pass\ benefit\ after\ 3\ months|vogue\ pass\ benefits\ after\ 3\ months|vogue\ pass\ benefit\ after\ six\ months|vogue\ pass\ benefits\ after\ six\ months|vogue\ pass\ benefits\ worth\ \$500|vogue\ pass\ benefits\ worth\ \$100|vogue\ pass\ benefit\ valued\ at\ \$500|vogue\ pass\ benefits\ valued\ at\ \$500|vogue\ pass\ benefit\ worth\ 500|vogue\ pass\ benefits\ worth\ 500|vogue\ pass\ benefit\ worth\ 500\ dollars|vogue\ pass\ benefits\ worth\ 500\ dollars|a\ vogue\ pass\ benefit\ on\ offer|the\ vogue\ pass\ benefit\ on\ offer|vogue﻿pass﻿benefit|vogue﻿pass﻿benefits|vogue\ pass﻿benefit|vogue\ pass﻿benefits|vogue﻿pass\ benefit|plus\ a\ vogue\ pass\ benefit|plus\ a\ vogue\ pass\ benefits|plus\ a\ vogue\-pass\-benefit|plus\ a\ vogue\-pass\-benefits|also\ a\ vogue\ pass\ benefit|also\ a\ vogue\ pass\ benefits|also\ a\ vogue\-pass\-benefit|also\ a\ vogue\-pass\-benefits|plus\ the\ vogue\ pass\ benefit|plus\ the\ vogue\ pass\ benefits|plus\ the\ vogue\-pass\-benefit|plus\ the\ vogue\-pass\-benefits|also\ the\ vogue\ pass\ benefit|also\ the\ vogue\ pass\ benefits|also\ the\ vogue\-pass\-benefit|also\ the\ vogue\-pass\-benefits|plus\ vogue\-pass\-benefit|plus\ vogue\-pass\-benefits|also\ vogue\-pass\-benefit|also\ vogue\-pass\-benefits|vogue\ pass\ benefit\ worth\ up\ to\ \$500|vogue\ pass\ benefits\ worth\ up\ to\ \$500|vogue\ pass\ benefit\ worth\ up\ to\ \$100|vogue\ pass\ benefits\ worth\ up\ to\ \$100|vogue\ pass\ benefit\ worth\ up\ to\ \$250|vogue\ pass\ benefits\ worth\ up\ to\ \$250|vogue\ pass\ benefit\ worth\ up\ to\ \$1000|vogue\ pass\ benefits\ worth\ up\ to\ \$1000|vogue\ pass\ benefit\ worth\ up\ to\ 500\ dollars|vogue\ pass\ benefits\ worth\ up\ to\ 500\ dollars|vogue\ pass\ benefit\ on\ offer\ now|vogue\ pass\ benefits\ on\ offer\ now|vogue\ pass\ benefit\ after\ three\ months|vogue\ pass\ benefits\ after\ three\ months|vogue\ pass\ benefit\ after\ 6\ months|vogue\ pass\ benefits\ after\ 6\ months|vogue\ pass\ benefit\ after\ one\ year|vogue\ pass\ benefits\ after\ one\ year|vogue\ pass\ benefit\ after\ 1\ year|vogue\ pass\ benefits\ after\ 1\ year|vogue\ pass\ benefit\ after\ 12\ months|vogue\ pass\ benefits\ after\ 12\ months|vogue\ pass\ benefit\ from\ day\ 1|vogue\ pass\ benefits\ from\ day\ 1|vogue\ pass\ benefit\ starting\ day\ one|vogue\ pass\ benefits\ starting\ day\ one|vogue\ pass\ benefit\ after\ 90\ days\ of\ employment|vogue\ pass\ benefits\ after\ 90\ days\ of\ employment|vogue\ pass\ benefit\ provided\ to\ all\ team\ members|vogue\ pass\ benefits\ provided\ to\ all\ team\ members|a\ vogue\ pass\ benefit\ worth\ \$500|the\ vogue\ pass\ benefit\ worth\ \$500|a\ vogue\ pass\ benefits\ on\ offer|the\ vogue\ pass\ benefits\ on\ offer|a\ vogue\ pass\ benefit\ on\ offer\ now|the\ vogue\ pass\ benefit\ on\ offer\ now|plus\ a\ vogue\ pass\ benefit\ program|also\ a\ vogue\ pass\ benefit\ program|vogue\ pass\ benefit\ program\ on\ offer|vogue\ pass\ benefits\ program\ on\ offer|vogue\ pass\ benefit\ perk\ on\ offer|vogue\ pass\ benefits\ perk\ on\ offer|vogue\ pass\ benefit\ etc|vogue\ pass\ benefits\ etc|vogue\ pass\ benefit\ etc\.|vogue\ pass\ benefits\ etc\.|vogue\ pass\ benefit\ provided!|vogue\ pass\ benefits\ provided!|vogue\ pass\ benefit\ as\ standard|vogue\ pass\ benefits\ as\ standard|vogue\ pass\ benefit\ included\ now|vogue\ pass\ benefits\ included\ now|vogue\ pass\ benefit\ included\ daily|vogue\ pass\ benefits\ included\ daily|vogue\ pass\ benefit\ included\ weekly|vogue\ pass\ benefits\ included\ weekly|vogue\ pass\ benefit\ included\ monthly|vogue\ pass\ benefits\ included\ monthly|vogue\ pass\ benefit\ included\ today|vogue\ pass\ benefits\ included\ today|vogue\ pass\ benefit\ provided\ now|vogue\ pass\ benefits\ provided\ now|vogue\ pass\ benefit\ provided\ daily|vogue\ pass\ benefits\ provided\ daily|vogue\ pass\ benefit\ provided\ today|vogue\ pass\ benefits\ provided\ today|a\ vogue\ pass\ benefit!|a\ vogue\ pass\ benefits!|the\ vogue\ pass\ benefit!|a\ vogue\ pass\ benefit\ included\ now|the\ vogue\ pass\ benefit\ included\ now|a\ vogue\ pass\ benefit\ etc|the\ vogue\ pass\ benefit\ etc|vogue\-pass\-benefit\ etc|vogue\-pass\-benefits\ etc|vogue\-pass\-benefit\ included\ now|vogue\-pass\-benefits\ included\ now|vogue\ pass\ benefit\ upon\ hire|vogue\ pass\ benefits\ upon\ hire|vogue\ pass\ benefit\ on\ hire|vogue\ pass\ benefits\ on\ hire|vogue\ pass\ benefit\ at\ hire|vogue\ pass\ benefits\ at\ hire|vogue\ pass\ benefit\ upon\ hiring|vogue\ pass\ benefits\ upon\ hiring|vogue\ pass\ benefit\ when\ hired|vogue\ pass\ benefits\ when\ hired|vogue\ pass\ benefit\ after\ hiring|vogue\ pass\ benefits\ after\ hiring|vogue\ pass\ benefit\ upon\ starting|vogue\ pass\ benefits\ upon\ starting|vogue\ pass\ benefit\ on\ starting|vogue\ pass\ benefits\ on\ starting|vogue\ pass\ benefit\ upon\ joining\ us|vogue\ pass\ benefits\ upon\ joining\ us|vogue\ pass\ benefit\ upon\ employment|vogue\ pass\ benefits\ upon\ employment|vogue\ pass\ benefit\ on\ employment|vogue\ pass\ benefits\ on\ employment|vogue\ pass\ benefit\ from\ hire|vogue\ pass\ benefits\ from\ hire|vogue\ pass\ benefit\ upon\ onboarding|vogue\ pass\ benefits\ upon\ onboarding|vogue\ pass\ benefit\ after\ onboarding|vogue\ pass\ benefits\ after\ onboarding|vogue\ pass\ benefit\ upon\ acceptance|vogue\ pass\ benefits\ upon\ acceptance|vogue\ pass\ benefit\ on\ acceptance|vogue\ pass\ benefits\ on\ acceptance|a\ vogue\ pass\ benefit\ upon\ hire|the\ vogue\ pass\ benefit\ upon\ hire|vogue\-pass\-benefit\ upon\ hire|vogue\-pass\-benefits\ upon\ hire|vogue\ pass\ benefit\ effective\ immediately|vogue\ pass\ benefits\ effective\ immediately|vogue\ pass\ benefit\ effective\ on\ hire|vogue\ pass\ benefits\ effective\ on\ hire|vogue\ pass\ benefit\ effective\ upon\ hire|vogue\ pass\ benefits\ effective\ upon\ hire|vogue\ pass\ benefit\ starting\ immediately|vogue\ pass\ benefits\ starting\ immediately|vogue\ pass\ benefit\ available\ immediately|vogue\ pass\ benefits\ available\ immediately|vogue\ pass\ benefit\ from\ the\ start|vogue\ pass\ benefits\ from\ the\ start|vogue\ pass\ benefit\ right\ away|vogue\ pass\ benefits\ right\ away|vogue\ pass\ benefit\ on\ day\ one|vogue\ pass\ benefits\ on\ day\ one|vogue\ pass\ benefit\ from\ your\ first\ day|vogue\ pass\ benefits\ from\ your\ first\ day|vogue\ pass\ benefit\ on\ your\ first\ day|vogue\ pass\ benefits\ on\ your\ first\ day|vogue\ pass\ benefit\ from\ your\ start\ date|vogue\ pass\ benefits\ from\ your\ start\ date|vogue\ pass\ benefit\ on\ your\ start\ date|vogue\ pass\ benefits\ on\ your\ start\ date|vogue\ pass\ benefit\ upon\ your\ start\ date|vogue\ pass\ benefits\ upon\ your\ start\ date|vogue\ pass\ benefit\ effective\ day\ one|vogue\ pass\ benefits\ effective\ day\ one|vogue\ pass\ benefit\ starting\ day\ 1|vogue\ pass\ benefits\ starting\ day\ 1|vogue\ pass\ benefit\ from\ the\ first\ day|vogue\ pass\ benefits\ from\ the\ first\ day|a\ vogue\ pass\ benefit\ effective\ immediately|the\ vogue\ pass\ benefit\ effective\ immediately|vogue\-pass\-benefit\ effective\ immediately|vogue\-pass\-benefits\ effective\ immediately|vogue\ pass\ benefit\ on\ request|vogue\ pass\ benefits\ on\ request|vogue\ pass\ benefit\ upon\ request|vogue\ pass\ benefits\ upon\ request|vogue\ pass\ benefit\ by\ request|vogue\ pass\ benefits\ by\ request|vogue\ pass\ benefit\ available\ on\ request|vogue\ pass\ benefits\ available\ on\ request|vogue\ pass\ benefit\ available\ upon\ request|vogue\ pass\ benefits\ available\ upon\ request|vogue\ pass\ benefit\ on\ demand|vogue\ pass\ benefits\ on\ demand|vogue\ pass\ benefit\ upon\ demand|vogue\ pass\ benefits\ upon\ demand|vogue\ pass\ benefit\ by\ demand|vogue\ pass\ benefits\ by\ demand|vogue\ pass\ benefit\ available\ on\ demand|vogue\ pass\ benefits\ available\ on\ demand|vogue\ pass\ benefit\ when\ requested|vogue\ pass\ benefits\ when\ requested|vogue\ pass\ benefit\ if\ requested|vogue\ pass\ benefits\ if\ requested|vogue\ pass\ benefit\ as\ requested|vogue\ pass\ benefits\ as\ requested|vogue\ pass\ benefit\ on\ application|vogue\ pass\ benefits\ on\ application|vogue\ pass\ benefit\ upon\ application|vogue\ pass\ benefits\ upon\ application|vogue\ pass\ benefit\ by\ application|vogue\ pass\ benefits\ by\ application|vogue\ pass\ benefit\ when\ you\ apply|vogue\ pass\ benefits\ when\ you\ apply|a\ vogue\ pass\ benefit\ on\ request|the\ vogue\ pass\ benefit\ on\ request|vogue\-pass\-benefit\ on\ request|vogue\-pass\-benefits\ on\ request|vogue\ pass\ benefit\ tax\-free|vogue\ pass\ benefits\ tax\-free|vogue\ pass\ benefit\ tax\ free|vogue\ pass\ benefits\ tax\ free|vogue\ pass\ benefit\ pre\-tax|vogue\ pass\ benefits\ pre\-tax|vogue\ pass\ benefit\ post\-tax|vogue\ pass\ benefits\ post\-tax|vogue\ pass\ benefit\ after\ tax|vogue\ pass\ benefits\ after\ tax|vogue\ pass\ benefit\ before\ tax|vogue\ pass\ benefits\ before\ tax|vogue\ pass\ benefit\ tax\ exempt|vogue\ pass\ benefits\ tax\ exempt|vogue\ pass\ benefit\ tax\-exempt|vogue\ pass\ benefits\ tax\-exempt|vogue\ pass\ benefit\ grossed\ up|vogue\ pass\ benefits\ grossed\ up|vogue\ pass\ benefit\ net\ of\ tax|vogue\ pass\ benefits\ net\ of\ tax|vogue\ pass\ benefit\ tax\ advantaged|vogue\ pass\ benefits\ tax\ advantaged|vogue\ pass\ benefit\ tax\-advantaged|vogue\ pass\ benefits\ tax\-advantaged|vogue\ pass\ benefit\ with\ tax\ relief|vogue\ pass\ benefits\ with\ tax\ relief|vogue\ pass\ benefit\ including\ tax\ relief|vogue\ pass\ benefits\ including\ tax\ relief|vogue\ pass\ benefit\ tax\ deductible|vogue\ pass\ benefits\ tax\ deductible|vogue\ pass\ benefit\ tax\-deductible|vogue\ pass\ benefits\ tax\-deductible|a\ vogue\ pass\ benefit\ tax\-free|the\ vogue\ pass\ benefit\ tax\-free|vogue\-pass\-benefit\ tax\-free|vogue\-pass\-benefits\ tax\-free|vogue\ pass\ benefit\ paid\ in\ cash|vogue\ pass\ benefits\ paid\ in\ cash|vogue\ pass\ benefit\ paid\ by\ card|vogue\ pass\ benefits\ paid\ by\ card|vogue\ pass\ benefit\ paid\ via\ payroll|vogue\ pass\ benefits\ paid\ via\ payroll|vogue\ pass\ benefit\ in\ cash|vogue\ pass\ benefits\ in\ cash|vogue\ pass\ benefit\ by\ cheque|vogue\ pass\ benefits\ by\ cheque|vogue\ pass\ benefit\ by\ check|vogue\ pass\ benefits\ by\ check|vogue\ pass\ benefit\ via\ bank\ transfer|vogue\ pass\ benefits\ via\ bank\ transfer|vogue\ pass\ benefit\ by\ bank\ transfer|vogue\ pass\ benefits\ by\ bank\ transfer|vogue\ pass\ benefit\ direct\ deposit|vogue\ pass\ benefits\ direct\ deposit|vogue\ pass\ benefit\ in\ advance|vogue\ pass\ benefits\ in\ advance|vogue\ pass\ benefit\ in\ arrears|vogue\ pass\ benefits\ in\ arrears|vogue\ pass\ benefit\ upfront|vogue\ pass\ benefits\ upfront|vogue\ pass\ benefit\ on\ payday|vogue\ pass\ benefits\ on\ payday|vogue\ pass\ benefit\ paid\ monthly|vogue\ pass\ benefits\ paid\ monthly|vogue\ pass\ benefit\ paid\ weekly|vogue\ pass\ benefits\ paid\ weekly|vogue\ pass\ benefit\ paid\ annually|vogue\ pass\ benefits\ paid\ annually|a\ vogue\ pass\ benefit\ paid\ in\ cash|the\ vogue\ pass\ benefit\ paid\ in\ cash|vogue\-pass\-benefit\ paid\ in\ cash|vogue\-pass\-benefits\ paid\ in\ cash|vogue\ pass\ benefit\ subject\ to\ approval|vogue\ pass\ benefits\ subject\ to\ approval|vogue\ pass\ benefit\ upon\ approval|vogue\ pass\ benefits\ upon\ approval|vogue\ pass\ benefit\ after\ approval|vogue\ pass\ benefits\ after\ approval|vogue\ pass\ benefit\ with\ manager\ approval|vogue\ pass\ benefits\ with\ manager\ approval|vogue\ pass\ benefit\ subject\ to\ eligibility|vogue\ pass\ benefits\ subject\ to\ eligibility|vogue\ pass\ benefit\ if\ eligible|vogue\ pass\ benefits\ if\ eligible|vogue\ pass\ benefit\ when\ eligible|vogue\ pass\ benefits\ when\ eligible|vogue\ pass\ benefit\ for\ eligible\ employees|vogue\ pass\ benefits\ for\ eligible\ employees|vogue\ pass\ benefit\ for\ eligible\ staff|vogue\ pass\ benefits\ for\ eligible\ staff|vogue\ pass\ benefit\ while\ supplies\ last|vogue\ pass\ benefits\ while\ supplies\ last|vogue\ pass\ benefit\ limited\ availability|vogue\ pass\ benefits\ limited\ availability|vogue\ pass\ benefit\ first\ come\ first\ served|vogue\ pass\ benefits\ first\ come\ first\ served|vogue\ pass\ benefit\ subject\ to\ change|vogue\ pass\ benefits\ subject\ to\ change|vogue\ pass\ benefit\ may\ change|vogue\ pass\ benefits\ may\ change|vogue\ pass\ benefit\ at\ company\ discretion|vogue\ pass\ benefits\ at\ company\ discretion|vogue\ pass\ benefit\ with\ approval|vogue\ pass\ benefits\ with\ approval|a\ vogue\ pass\ benefit\ subject\ to\ approval|the\ vogue\ pass\ benefit\ subject\ to\ approval|vogue\-pass\-benefit\ subject\ to\ approval|vogue\-pass\-benefits\ subject\ to\ approval|vogue\ pass\ benefit\ via\ payroll|vogue\ pass\ benefits\ via\ payroll|vogue\ pass\ benefit\ through\ payroll|vogue\ pass\ benefits\ through\ payroll|vogue\ pass\ benefit\ enrollment|vogue\ pass\ benefits\ enrollment|vogue\ pass\ benefit\ enrolment|vogue\ pass\ benefits\ enrolment|vogue\ pass\ benefit\ for\ households|vogue\ pass\ benefits\ for\ households|vogue\ pass\ benefit\ \(hybrid\)|vogue\ pass\ benefits\ \(hybrid\)|vogue\ pass\ benefits\ \(remote\)|vogue\ pass\ benefit\ \(onsite\)|vogue\ pass\ benefits\ \(onsite\)|vogue\ pass\ benefit\ payroll\ deduction|vogue\ pass\ benefits\ payroll\ deduction|competitive\ vogue\ pass\ benefit|competitive\ vogue\ pass\ benefits|a\ competitive\ vogue\ pass\ benefit|the\ competitive\ vogue\ pass\ benefit|vogue\-pass\-benefit\ via\ payroll|vogue\-pass\-benefits\ via\ payroll|vogue\-pass\-benefit\ enrollment|vogue\-pass\-benefits\ enrollment|competitive\ vogue\-pass\-benefit|competitive\ vogue\-pass\-benefits)[.!)]?$/.test(x));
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
