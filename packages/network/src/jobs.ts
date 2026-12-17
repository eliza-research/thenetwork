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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:soca\ credit\ benefit|soca\ credit\ benefit\ program|soca\ credit\ provided\ benefit|soca\ credit\ allowance\ benefit|soca\ credit\ stipend\ benefit|soca\ credit\ coverage\ benefit|soca\ credit\ perk\ benefit\ program|soca\ credit\ access\ benefit\ program|soca\ credit\ benefit\ provided|employee\ soca\ credit\ benefit|soca\ credit\ benefit\ program\ provided|soca\ credit\ benefits|soca\ credit\ benefit\ included|soca\ credit\ benefit\ package|includes\ soca\ credit\ benefit|free\ soca\ credit\ benefit|soca\ credit\ benefit\-program|soca\-credit\ benefit\-program|soca\ credit\ benefit\ plan|soca\ credit\ benefit\ offered|soca\ credit\ benefits\ program|soca\ credit\-benefit|soca\-credit\ benefit|soca\-credit\-benefit|soca\ credit\-benefit\ program|soca\ credit\ benefits\ package|employee\ soca\ credit\ benefits|soca\ credit\ benefits\ included|soca\-credit\ benefits|soca\ credit\ benefits\ plan|soca\ credit\ benefits\ offered|includes\ soca\ credit\ benefits|free\ soca\ credit\ benefits|a\ soca\ credit\ benefit|the\ soca\ credit\ benefit|\(soca\ credit\ benefit\)|soca\ credit\ benefit\?|soca\ credit\ benefit:|soca\ credit\ benefits\ program\ provided|soca–credit\ benefit|a\ soca\ credit\ benefits|the\ soca\ credit\ benefits|free\ soca\ credit\ benefits\ program|includes\ soca\ credit\ benefit\ program|free\ soca\ credit\ benefit\ program|soca\ credit\ benefit\ available|soca\ credit\ benefits\ available|employee\ soca\ credit\ benefits\ program|our\ soca\ credit\ benefit|with\ soca\ credit\ benefit|soca\ credit–benefit|soca\ credit\ benefit\ for\ employees|soca\ credit\ benefits\ for\ employees|soca\ credit\ benefit\ for\ all\ employees|soca\ credit\ benefits\ for\ all\ employees|soca\ credit\ benefit\ for\ staff|soca\ credit\ benefits\ for\ staff|soca\ credit\ benefit\ for\ all\ staff|soca\ credit\ benefits\ for\ all\ staff|soca—credit\ benefit|soca\ credit—benefit|soca—credit\ benefits|soca\ credit—benefits|soca–credit\ benefits|soca\ credit–benefits|soca\ credit\-benefits|soca\-credit\-benefits|soca\ credit\-benefits\ program|soca\-credit\ benefits\ program|soca\-credit\ benefit\ program|soca\-credit\ benefit\ plan|soca\-credit\ benefits\ plan|soca\ credit\ benefit\ programs|soca\ credit\ benefits\ programs|soca\ credit\ benefits\-program|soca–credit\ benefit\ program|soca—credit\ benefit\ program|a\ soca\ credit\ benefit\ program|the\ soca\ credit\ benefit\ program|a\ soca\ credit\ benefits\ program|soca–credit–benefit|soca–credit–benefits|soca—credit—benefit|soca\ credit\ benefit\ for\ team|soca\ credit\ benefits\ for\ team|soca\ credit\ benefit\ for\ the\ team|soca\ credit\ benefits\ for\ the\ team|including\ soca\ credit\ benefit|including\ soca\ credit\ benefits|includes\ a\ soca\ credit\ benefit|includes\ the\ soca\ credit\ benefit|including\ a\ soca\ credit\ benefit|including\ the\ soca\ credit\ benefit|your\ soca\ credit\ benefit|soca\ credit\ benefit\ packages|soca\ credit\ benefit\ plans|soca\ credit\ benefits\ packages|soca\ credit\ benefits\ plans|soca\ credit\ benefit\ for\ everyone|soca\ credit\ benefits\ for\ everyone|soca\ credit\ benefit\ for\ members|soca\ credit\ benefit\ for\ workers|soca—credit—benefits|soca\ credit\ benefit\ for\ team\ members|soca\ credit\ benefits\ for\ team\ members|soca\ credit\ benefit\ for\ the\ team\ members|soca\ credit\ benefit\ for\ all\ team\ members|soca\ credit\ benefit\ for\ colleagues|soca\ credit\ benefits\ for\ colleagues|soca\ credit\ benefit\ for\ teammates|soca\ credit\ benefits\ for\ teammates|soca\ credit\ benefits\ for\ workers|soca\ credit\ benefit\ for\ all\ workers|soca\ credit\ benefit\ for\ personnel|soca\ credit\ benefits\ for\ personnel|soca\ credit\ benefits\ for\ all\ workers|soca\ credit\ benefit\ for\ all\ colleagues|soca\ credit\ benefits\ for\ all\ colleagues|soca\ credit\ benefit\ for\ all\ teammates|soca\ credit\ benefits\ for\ all\ teammates|soca\ credit\ benefit\ for\ all\ personnel|soca\ credit\ benefits\ for\ all\ personnel|soca\ credit\ benefits\ for\ all\ members|soca\ credit\ benefit\ for\ all\ members|soca\ credit\ benefit\ program\ for\ employees|soca\ credit\ benefits\ program\ for\ employees|soca\ credit\ benefit\ plan\ for\ staff|soca\ credit\ benefits\ plan\ for\ staff|soca\ credit\ benefit\ program\ for\ staff|soca\ credit\ benefit\ plan\ for\ employees|soca\ credit\ benefits\ program\ for\ staff|soca\ credit\ benefits\ plan\ for\ employees|soca\ credit\ benefit\ for\ our\ staff|soca\ credit\ benefits\ for\ our\ staff|soca\ credit\ benefit\ for\ our\ team|soca\ credit\ benefits\ for\ our\ team|soca\ credit\ benefit\ for\ our\ employees|employee\ soca\ credit\ benefit\ program|employee\ soca\ credit\ benefit\ plan|employees\ soca\ credit\ benefit\ program|staff\ soca\ credit\ benefit\ program|monthly\ soca\ credit\ benefit|monthly\ soca\ credit\ benefits|monthly\ soca\ credit\ benefit\ program|monthly\ soca\ credit\ benefits\ program|monthly\ soca\ credit\ benefit\ plan|monthly\ soca\ credit\ benefits\ plan|free\ soca\ credit\ benefit\ plan|free\ soca\ credit\ benefits\ plan|soca\ credit\ benefit\ plan\ provided|soca\ credit\ benefits\ plan\ provided|soca\ credit\ benefit\ package\ provided|our\ soca\ credit\ benefits|soca\-credit\ benefit\ for\ staff|soca\-credit\ benefits\ for\ staff|soca\-credit\ benefit\ for\ employees|soca\-credit\ benefit\ for\ team|soca\-credit\ benefit\ for\ all\ employees|soca\-credit\ benefit\ for\ all\ staff|soca\ credit\ benefit\ for\ contractors|soca\ credit\ benefits\ for\ contractors|soca\ credit\ benefit\ scheme|soca\ credit\ benefits\ scheme|a\ soca\-credit\-benefit|a\ soca\-credit\ benefit|a\ soca\ credit\-benefit|the\ soca\-credit\-benefit|the\ soca\-credit\ benefits|the\ soca\ credit\-benefits|the\ soca\-credit\-benefits|soca\-credit\ benefits\ programs|soca\-credit\-benefits\ programs|soca\ credit\-benefits\ programs|annual\ soca\ credit\ benefit|annual\ soca\ credit\ benefits|annual\ soca\ credit\ benefit\ program|annual\ soca\ credit\ benefit\ plan|soca\ credit\ benefit\ for\ interns|soca\ credit\ benefits\ for\ interns|soca\ credit\ benefit\ program\ for\ interns|generous\ soca\ credit\ benefit|generous\ soca\ credit\ benefits|soca\ credit\ benefit\ for\ you|soca\ credit\ benefits\ for\ you|with\ a\ soca\ credit\ benefit|with\ a\ soca\ credit\ benefits|soca\ credit\ benefit\ program\ for\ team|soca\ credit\ benefits\ program\ for\ team|soca\ credit\ benefit\ plan\ for\ team|soca\ credit\ benefits\ plan\ for\ team|soca\ credit\ benefit\ program\ for\ the\ team|soca\ credit\ benefit\ plan\ for\ the\ team|soca\ credit\ benefit\ program\ for\ our\ team|soca\ credit\ benefit\ plan\ for\ our\ team|soca\ credit\ benefit\ package\ for\ team|soca\ credit\ benefits\ package\ for\ team|soca\ credit\ benefit\ programs\ for\ team|soca\ credit\ benefit\ plans\ for\ team|soca\ credit\ benefit\ for\ new\ hires|soca\ credit\ benefits\ for\ new\ hires|soca\ credit\ benefit\ program\ for\ new\ hires|quarterly\ soca\ credit\ benefit|quarterly\ soca\ credit\ benefits|quarterly\ soca\ credit\ benefit\ program|quarterly\ soca\ credit\ benefit\ plan|soca\ credits\ benefit|soca\ credits\ benefits|soca\ credit\ benefit\ monthly|soca\ credit\ benefits\ monthly|wellness\ soca\ credit\ benefit|soca\ credit\ benefit\.\.\.|soca\ credit\ benefit\ program\ for\ all\ employees|soca\ credit\ benefit\ plan\ for\ all\ staff|soca\ credit\ benefit\ package\ for\ employees|soca\ credit\ benefit\ program\ for\ contractors|soca\ credit\ benefit\ scheme\ for\ employees|soca\ credit\ benefit\ available\ for\ employees|soca\ credit\ benefit\ included\ for\ staff|soca\ credit\ benefit\ stipend|soca\ credit\ benefit\ of\ \$100|soca\ credit\ benefits\ program\ for\ all\ employees|soca\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ soca\ credit\ benefit|free\ monthly\ soca\ credit\ benefits|monthly\ free\ soca\ credit\ benefit|free\ weekly\ soca\ credit\ benefit|free\ annual\ soca\ credit\ benefit|free\ quarterly\ soca\ credit\ benefit|weekly\ soca\ credit\ benefit|weekly\ soca\ credit\ benefits|daily\ soca\ credit\ benefit|daily\ soca\ credit\ benefits|generous\ soca\ credit\ benefit\ program|generous\ soca\ credit\ benefits\ program|generous\ soca\ credit\ benefit\ plan|generous\ soca\ credit\ benefit\ package|monthly\ soca\ credit\ benefit\ package|monthly\ soca\ credit\ benefits\ package|annual\ soca\ credit\ benefit\ package|quarterly\ soca\ credit\ benefit\ package|weekly\ soca\ credit\ benefit\ package|monthly\ soca\ credit\ stipend\ benefit|soca\ credit\ benefit\ entitlement|soca\ credit\ benefits\ entitlement|soca\ credit\ benefit\ offer|soca\ credit\ benefits\ offer|soca\ credit\ benefit\ perk|soca\ credit\ benefits\ perk|soca\ credit\ benefit\ available\ for\ staff|soca\ credit\ benefit\ \(included\)|soca\ credit\ benefits\ \(included\)|free\ soca\ credit\ benefit\ for\ staff|free\ soca\ credit\ benefits\ for\ staff|free\ soca\ credit\ benefit\ for\ employees|free\ soca\ credit\ benefits\ for\ employees|free\ soca\ credit\ benefit\ for\ team|free\ soca\ credit\ benefit\ for\ all\ staff|free\ soca\ credit\ benefit\ for\ our\ staff|free\ soca\ credit\ benefit\ for\ our\ team|our\ soca\ credit\ benefit\ program|our\ soca\ credit\ benefits\ program|our\ soca\ credit\ benefit\ plan|our\ soca\ credit\ benefits\ plan|our\ soca\ credit\ benefit\ package|our\ soca\ credit\ benefits\ package|your\ soca\ credit\ benefit\ program|your\ soca\ credit\ benefit\ plan|soca\ credit\ benefit\ for\ remote\ staff|soca\ credit\ benefits\ for\ remote\ staff|soca\ credit\ benefit\ for\ remote\ employees|soca\ credit\ benefits\ for\ remote\ employees|soca\ credit\ benefit\ for\ remote\ team|soca\ credit\ benefit\ for\ remote\ workers|soca\ credit\ benefit\ for\ remote\ team\ members|remote\ soca\ credit\ benefit|remote\ soca\ credit\ benefits|remote\ soca\ credit\ benefit\ program|soca\ credit\ benefit\ for\ hybrid\ staff|soca\ credit\ benefit\ for\ hybrid\ employees|hybrid\ soca\ credit\ benefit|soca\ credit\ benefit\ for\ on\-site\ staff|staff\ soca\ credit\ benefit|staff\ soca\ credit\ benefits|soca\ credit\ benefit\ schemes|soca\ credit\ benefits\ schemes|soca\ credit\ benefit\ of\ \$50|soca\ credit\ benefits\ of\ \$50|soca\ credit\ benefit\ of\ \$25|soca\ credit\ benefit\ of\ \$200|monthly\ free\ soca\ credit\ benefits|free\ monthly\ soca\ credit\ benefit\ program|with\ soca\ credit\ benefits|with\ the\ soca\ credit\ benefit|with\ the\ soca\ credit\ benefits|our\ soca\ credit\ benefit\ for\ staff|our\ soca\ credit\ benefits\ for\ staff|our\ soca\ credit\ benefit\ for\ employees|our\ soca\ credit\ benefit\ for\ team|your\ soca\ credit\ benefit\ for\ staff|soca\ credit\ benefits\ provided|soca\ credit\ benefit\ provided\ for\ staff|weekly\ soca\ credit\ benefit\ program|weekly\ soca\ credit\ benefits\ program|weekly\ soca\ credit\ benefit\ plan|daily\ soca\ credit\ benefit\ program|soca\ credit\ benefit\ for\ part\-timers|soca\ credit\ benefits\ for\ part\-timers|soca\ credit\ benefit\ for\ part\-time\ staff|soca\ credit\ benefit\ for\ full\-time\ staff|complimentary\ soca\ credit\ benefit|complimentary\ soca\ credit\ benefits|soca\ credit\ benefit\ for\ vendors|soca\ credit\ benefits\ for\ vendors|soca\ credit\ benefit\ onsite|soca\ credit\ benefits\ onsite|soca\ credit\ benefit\ on\-site|soca\ credit\ benefit\ for\ seasonal\ staff|soca\ credit\ benefits\ for\ seasonal\ staff|soca\ credit\ benefit\ for\ temporary\ staff|soca\ credit\ benefits\ for\ temporary\ staff|soca\ credit\ benefit\ for\ contract\ staff|soca\ credit\ benefits\ for\ contract\ staff|soca\ credit\ benefits\ for\ on\-site\ staff|soca\ credit\ benefits\ for\ on\-site\ employees|soca\ credit\ benefits\ for\ hybrid\ staff|soca\ credit\ benefits\ for\ hybrid\ employees|soca\ credit\ benefit\ for\ hybrid\ team|soca\ credit\ benefits\ for\ hybrid\ team|soca\ credit\ benefits\ for\ remote\ workers|soca\ credit\ benefit\ for\ on\-site\ team|soca\ credit\ benefits\ for\ on\-site\ team|soca\ credit\ benefit\ for\ on\-site\ workers|soca\ credit\ benefits\ for\ on\-site\ workers|soca\ credit\ benefit\ included\ for\ everyone|soca\ credit\ benefits\ included\ for\ everyone|soca\ credit\ benefit\ \(free\)|soca\ credit\ benefits\ \(free\)|soca\ credit\ benefit\ for\ seasonal\ employees|soca\ credit\ benefit\ for\ temporary\ employees|seasonal\ soca\ credit\ benefit|temporary\ soca\ credit\ benefit|soca\ credit\ benefit\ for\ seasonal\ workers|soca\ credit\ benefits\ for\ seasonal\ workers|soca\ credit\ benefit\ for\ contract\ workers|soca\ credit\ benefits\ for\ contract\ workers|soca\ credit\ benefit\ for\ hybrid\ workers|soca\ credit\ benefits\ for\ hybrid\ workers|soca\ credit\ benefit\ options|soca\ credit\ benefits\ options|soca\ credit\ benefit\ option|soca\ credit\ benefit\ for\ volunteers|soca\ credit\ benefits\ for\ volunteers|soca\ credit\ benefits\?|soca\ credit\ benefits:|soca\ credit\ benefits\.|soca\ credit\ benefits!|soca\ credit\ benefits\)|soca\ credit\ benefit\ included\ for\ all|employees\ soca\ credit\ benefit|employees\ soca\ credit\ benefits|a\ soca\ credit\ benefit\ for\ employees|a\ soca\ credit\ benefit\ for\ staff|the\ soca\ credit\ benefit\ for\ employees|the\ soca\ credit\ benefit\ for\ staff|soca\ credit\ benefit\ for\ the\ whole\ team|soca\ credit\ benefits\ for\ the\ whole\ team|soca\ credit\ benefit\ for\ everybody|soca\ credit\ benefits\ for\ everybody|paid\ soca\ credit\ benefit|paid\ soca\ credit\ benefits|soca\ credit\ benefit\ reimbursement|soca\ credit\ benefits\ reimbursement|soca\ credit\ benefit\ for\ new\ staff|soca\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ soca\ credit\ benefit|includes\ generous\ soca\ credit\ benefit|soca\ credit\ benefit\ for\ new\ employees|soca\ credit\ benefits\ for\ new\ employees|soca\ credit\ benefit\ for\ all|soca\ credit\ benefits\ for\ all|soca\ credit\ benefit\ for\ the\ staff|soca\ credit\ benefits\ for\ the\ staff|soca\ credit\ benefit\ for\ the\ employees|soca\ credit\ benefits\ for\ the\ employees|soca\ credit\ benefit\ for\ people|soca\ credit\ benefits\ for\ people|soca\ credit\ benefit\ for\ the\ office|soca\ credit\ benefits\ for\ the\ office|offers\ soca\ credit\ benefit|offers\ soca\ credit\ benefits|soca\ credit\ benefit\ at\ no\ cost|soca\ credit\ benefits\ at\ no\ cost|soca\ credit\ benefit\ annually|soca\ credit\ benefits\ annually|soca\ credit\ benefit\ yearly|soca\ credit\ benefits\ yearly|soca\ credit\ benefit\ for\ staff\ members|soca\ credit\ benefits\ for\ staff\ members|soca\ credit\ benefit\ of\ \$75|soca\ credit\ benefit\ of\ \$150|soca\ credit\ benefit\ of\ \$1000|yearly\ soca\ credit\ benefit|yearly\ soca\ credit\ benefits|we\ offer\ a\ soca\ credit\ benefit|we\ offer\ soca\ credit\ benefit|soca\ credit\ benefit\ applies|soca\ credit\ benefits\ apply|soca\ credit\ benefit\ eligibility|soca\ credit\ benefits\ eligibility|soca\ credit\ benefit\ for\ freelancers|soca\ credit\ benefits\ for\ freelancers|soca\ credit\ benefit\ for\ gig\ workers|soca\ credit\ benefit\ for\ shift\ workers|soca\ credit\ benefit\ for\ night\ staff|soca\ credit\ benefit\ for\ weekend\ staff|soca\ credit\ benefit\ for\ hourly\ staff|soca\ credit\ benefit\ for\ managers|soca\ credit\ benefit\ for\ directors|soca\ credit\ benefit\ for\ drivers|soca\ credit\ benefit\ for\ nurses|soca\ credit\ benefit\ for\ trainees|soca\ credit\ benefit\ for\ part\-time\ workers|soca\ credit\ benefits\ for\ part\-time\ workers|soca\ credit\ benefit\ for\ full\-time\ workers|soca\ credit\ benefits\ for\ full\-time\ workers|soca\ credit\ benefit\ for\ our\ contractors|soca\ credit\ benefits\ for\ our\ contractors|soca\ credit\ benefit\ of\ \$250|soca\ credit\ benefit\ of\ \$300|soca\ credit\ benefit\ worth\ \$100|soca\ credit\ benefit\ worth\ \$500|soca\ credit\ benefit\ up\ to\ \$100|soca\ credit\ benefits\ up\ to\ \$100|soca\ credit\ benefit\ \(monthly\)|soca\ credit\ benefits\ \(monthly\)|soca\ credit\ benefit\ \(remote\)|soca\ credit\ benefit\ \(for\ employees\)|soca\ credit\ benefit\ subsidy|soca\ credit\ benefit\ discount|soca\ credit\ benefit\ voucher|subsidized\ soca\ credit\ benefit|subsidized\ soca\ credit\ benefits|company\ soca\ credit\ benefit|company\ soca\ credit\ benefits|soca\ credit\ benefit\ –\ program|soca\ credit\ benefit\ –\ included|soca\ credit\ benefit!!|soca\ credit\ benefits!!|soca\ credit\ benefit!\?|soca\ credit\ benefit\ for\ students|soca\ credit\ benefits\ for\ students|soca\ credit\ benefit\ for\ learners|soca\ credit\ benefits\ for\ learners|soca\ credit\ benefit\ for\ pupils|soca\ credit\ benefit\ for\ teachers|soca\ credit\ benefit\ for\ parents|soca\ credit\ benefit\ for\ graduates|soca\ credit\ benefit\ for\ alumni|soca\ credit\ benefit\ for\ a\ student|student\ soca\ credit\ benefit|student\ soca\ credit\ benefits|soca\ credit\ benefit\ credit|soca\ credit\ benefits\ credit|soca\ credit\ benefit\ credits|soca\ credit\ benefit\ worth\ \$250|soca\ credit\ benefits\ worth\ \$250|soca\ credit\ benefit\ worth\ \$50|soca\ credit\ benefit\ worth\ \$200|soca\ credit\ benefit\ worth\ \$75|soca\ credit\ benefit\ worth\ \$150|soca\ credit\ benefit\ of\ \$500|soca\ credit\ benefits\ of\ \$500|soca\ credit\ benefit\ up\ to\ \$250|soca\ credit\ benefits\ up\ to\ \$250|soca\ credit\ benefit\ allowance|soca\ credit\ benefits\ allowance|soca\ credit\ benefit\ cashback|soca\ credit\ benefit\ rebate|soca\ credit\ benefit\ refund|soca\ credit\ benefit\-programs|soca\ credit\ benefits\-programs|soca\ credit\ benefit\-plans|soca\ credit\ benefit\-packages|soca\ credit\ benefit–program|soca\ credit\ benefit–programs|soca\ credit\ benefit–plan|soca\ credit\ benefit–plans|soca\ credit\ benefit–package|soca\ credit\ benefit–packages|soca\ credit\ benefits–program|soca\ credit\ benefits–programs|soca\ credit\ benefit—program|soca\ credit\ benefit—programs|soca\ credit\ benefit—plan|soca\ credit\ benefit—package|soca\ credit\ benefit\ \(staff\)|soca\ credit\ benefits\ \(staff\)|soca\ credit\ benefit\ \(employees\)|soca\ credit\ benefit\ \(team\)|soca\ credit\ benefit\ \(all\ staff\)|soca\ credit\ benefit\ \(everyone\)|soca\ credit\ benefit\ \(for\ staff\)|no\ soca\ credit\ benefit|no\ soca\ credit\ benefits|soca\ credit\ benefit\ policy|soca\ credit\ benefits\ policy|soca\ credit\ benefit\ policies|soca\ credit\ benefits–plan|soca\ credit\ benefits–plans|soca\ credit\ benefits–package|soca\ credit\ benefits–packages|soca\ credit\ benefits—program|soca\ credit\ benefits—programs|soca\ credit\ benefits—plan|soca\ credit\ benefits—plans|soca\ credit\ benefits—package|soca\ credit\ benefits—packages|soca\ credit\ benefit—plans|soca\ credit\ benefit—packages|soca\ credit\ benefit\-perk|soca\ credit\ benefit\-perks|soca\ credit\ benefits\-perk|soca\ credit\ benefit\-scheme|soca\ credit\ benefit\-schemes|soca\ credit\ benefit\-option|soca\ credit\ benefit\-options|soca\ credit\ benefit\-policy|soca\ credit\ benefit\-policies|soca\ credit\ benefit\-entitlement|soca\ credit\ benefit\-reimbursement|soca\ credit\ benefit\-stipend|soca\ credit\ benefit\-allowance|a\ soca\ credit\ benefit\ plan|a\ soca\ credit\ benefit\ plans|a\ soca\ credit\ benefit\ package|a\ soca\ credit\ benefit\ packages|a\ soca\ credit\ benefits\ plan|a\ soca\ credit\ benefits\ package|a\ soca\ credit\ benefit\ perk|a\ soca\ credit\ benefit\ scheme|a\ soca\ credit\ benefit\ policy|the\ soca\ credit\ benefit\ plan|the\ soca\ credit\ benefit\ package|the\ soca\ credit\ benefits\ plan|the\ soca\ credit\ benefits\ package|the\ soca\ credit\ benefit\ perk|the\ soca\ credit\ benefit\ scheme|soca\ credit\ benefit\ today|soca\ credit\ benefits\ today|soca\ credit\ benefit\ now|soca\ credit\ benefits\ now|soca\ credit\ benefit\ plan\ today|soca\ credit\ benefit\ program\ today|soca\ credit\ benefit\ of\ \$400|soca\ credit\ benefits\ of\ \$400|soca\ credit\ benefit\ worth\ \$400|soca\ credit\ benefits\ worth\ \$400|soca\ credit\ benefit\ up\ to\ \$400|soca\ credit\ benefits\ up\ to\ \$400|soca\ credit\ benefit\ of\ \$600|soca\ credit\ benefits\ of\ \$600|soca\ credit\ benefit\ worth\ \$600|soca\ credit\ benefits\ worth\ \$600|soca\ credit\ benefit\ up\ to\ \$600|soca\ credit\ benefits\ up\ to\ \$600|soca\ credit\ benefit\ of\ \$800|soca\ credit\ benefits\ of\ \$800|soca\ credit\ benefit\ worth\ \$800|soca\ credit\ benefits\ worth\ \$800|soca\ credit\ benefit\ up\ to\ \$800|soca\ credit\ benefits\ up\ to\ \$800|soca\ credit\ benefit\ for\ dads|soca\ credit\ benefits\ for\ dads|soca\ credit\ benefit\ for\ fathers|soca\ credit\ benefits\ for\ fathers|soca\ credit\ benefits\ for\ parents|soca\ credit\ benefit\ for\ crew|soca\ credit\ benefits\ for\ crew|soca\ credit\ benefit\ for\ aides|soca\ credit\ benefits\ for\ aides|soca\ credit\ benefit\ for\ temps|soca\ credit\ benefits\ for\ temps|soca\ credit\ benefit\ for\ helpers|soca\ credit\ benefits\ for\ helpers|soca\ credit\ benefit\ for\ apprentices|soca\ credit\ benefits\ for\ apprentices|soca\ credit\ benefit\ for\ applicants|soca\ credit\ benefits\ for\ applicants|soca\ credit\ benefit\ for\ candidates|soca\ credit\ benefits\ for\ candidates|soca\ credit\ benefit\ for\ executives|soca\ credit\ benefits\ for\ executives|soca\ credit\ benefit\ bonus|soca\ credit\ benefits\ bonus|soca\ credit\ benefit\ grant|soca\ credit\ benefits\ grant|soca\ credit\ benefit\ points|soca\ credit\ benefits\ points|soca\ credit\ benefit\ reward|soca\ credit\ benefits\ reward|soca\ credit\ benefit\ coverage|soca\ credit\ benefits\ coverage|soca\ credit\ benefit\ fund|soca\ credit\ benefits\ fund|soca\ credit\ benefit\ support|soca\ credit\ benefits\ support|additional\ soca\ credit\ benefit|additional\ soca\ credit\ benefits|extra\ soca\ credit\ benefit|extra\ soca\ credit\ benefits|soca\ credit\ benefit\ \$400|soca\ credit\ benefits\ \$400|soca\ credit\ benefit\ \$600|soca\ credit\ benefits\ \$600|soca\ credit\ benefit\ \$800|soca\ credit\ benefits\ \$800|soca\ credit\ benefit\ \$900|soca\ credit\ benefits\ \$900|soca\ credit\ benefit\ of\ \$900|soca\ credit\ benefits\ of\ \$900|soca\ credit\ benefit\ worth\ \$900|soca\ credit\ benefits\ worth\ \$900|soca\ credit\ benefit\ up\ to\ \$900|soca\ credit\ benefits\ up\ to\ \$900|soca\ credit\ benefit\ for\ moms|soca\ credit\ benefits\ for\ moms|soca\ credit\ benefit\ for\ mothers|soca\ credit\ benefits\ for\ mothers|soca\ credit\ benefit\ for\ kids|soca\ credit\ benefits\ for\ kids|soca\ credit\ benefit\ for\ children|soca\ credit\ benefits\ for\ children|soca\ credit\ benefit\ for\ seniors|soca\ credit\ benefits\ for\ seniors|soca\ credit\ benefit\ for\ retirees|soca\ credit\ benefits\ for\ retirees|soca\ credit\ benefit\ for\ veterans|soca\ credit\ benefits\ for\ veterans|soca\ credit\ benefit\ for\ spouses|soca\ credit\ benefits\ for\ spouses|soca\ credit\ benefit\ for\ partners|soca\ credit\ benefits\ for\ partners|soca\ credit\ benefit\ for\ families|soca\ credit\ benefits\ for\ families|soca\ credit\ benefit\ for\ dependents|soca\ credit\ benefits\ for\ dependents|soca\ credit\ benefit\ card|soca\ credit\ benefits\ card|soca\ credit\ benefit\ pass|soca\ credit\ benefits\ pass|soca\ credit\ benefit\ access|soca\ credit\ benefits\ access|soca\ credit\ benefit\ entry|soca\ credit\ benefits\ entry|soca\ credit\ benefit\ \$1000|soca\ credit\ benefits\ \$1000|soca\ credit\ benefit\ worth\ \$1000|soca\ credit\ benefits\ worth\ \$1000|soca\ credit\ benefit\ up\ to\ \$1000|soca\ credit\ benefits\ up\ to\ \$1000|soca\ credit\ benefit\ \$125|soca\ credit\ benefits\ \$125|soca\ credit\ benefit\ \$175|soca\ credit\ benefits\ \$175|soca\ credit\ benefit\ for\ grandparents|soca\ credit\ benefits\ for\ grandparents|soca\ credit\ benefit\ for\ toddlers|soca\ credit\ benefits\ for\ toddlers|soca\ credit\ benefit\ for\ infants|soca\ credit\ benefits\ for\ infants|soca\ credit\ benefit\ for\ babies|soca\ credit\ benefits\ for\ babies|soca\ credit\ benefit\ for\ teens|soca\ credit\ benefits\ for\ teens|soca\ credit\ benefit\ for\ teenagers|soca\ credit\ benefits\ for\ teenagers|soca\ credit\ benefit\ for\ adults|soca\ credit\ benefits\ for\ adults|soca\ credit\ benefit\ for\ women|soca\ credit\ benefits\ for\ women|soca\ credit\ benefit\ for\ men|soca\ credit\ benefits\ for\ men|soca\ credit\ benefit\ for\ girls|soca\ credit\ benefits\ for\ girls|soca\ credit\ benefit\ for\ boys|soca\ credit\ benefits\ for\ boys|soca\ credit\ benefit\ ticket|soca\ credit\ benefits\ ticket|soca\ credit\ benefits\ voucher|soca\ credit\ benefit\ membership|soca\ credit\ benefits\ membership|soca\ credit\ benefit\ subscription|soca\ credit\ benefits\ subscription|soca\ credit\ benefit\ \$1500|soca\ credit\ benefits\ \$1500|soca\ credit\ benefit\ worth\ \$1500|soca\ credit\ benefits\ worth\ \$1500|soca\ credit\ benefit\ up\ to\ \$1500|soca\ credit\ benefits\ up\ to\ \$1500|soca\ credit\ benefit\ \$225|soca\ credit\ benefits\ \$225|soca\ credit\ benefit\ \$275|soca\ credit\ benefits\ \$275|soca\ credit\ benefit\ is\ included|soca\ credit\ benefits\ are\ included|soca\ credit\ benefit\ is\ provided|soca\ credit\ benefits\ are\ provided|soca\ credit\ benefit\ \-\ included|soca\ credit\ benefits\ \-\ included|soca\ credit\ benefit\ \-\ provided|soca\ credit\ benefits\ \-\ provided|a\ monthly\ soca\ credit\ benefit|a\ monthly\ soca\ credit\ benefits|the\ monthly\ soca\ credit\ benefit|soca\ credit\ benefit\ per\ month|soca\ credit\ benefits\ per\ month|soca\ credit\ benefit\ per\ year|soca\ credit\ benefits\ per\ year|soca\ credit\ benefit\ \(worth\ \$100\)|soca\ credit\ benefits\ \(worth\ \$100\)|soca\ credit\ benefit\ \&\ more|soca\ credit\ benefits\ \&\ more|soca\ credit\ benefit\ from\ day\ one|soca\ credit\ benefits\ from\ day\ one|soca\ credit\ benefit\ for\ every\ employee|soca\ credit\ benefits\ for\ every\ employee|soca\ credit\ benefit\ for\ each\ employee|soca\ credit\ benefits\ for\ each\ employee|soca\ credit\ benefit\ for\ every\ worker|soca\ credit\ benefits\ for\ every\ worker|soca\ credit\ benefit\ for\ each\ worker|soca\ credit\ benefits\ for\ each\ worker|soca\ credit\ benefit\ for\ employee|soca\ credit\ benefits\ for\ employee|soca\ credit\ benefit\ for\ worker|soca\ credit\ benefits\ for\ worker|soca\ credit\ benefit\ for\ all\ the\ staff|soca\ credit\ benefits\ for\ all\ the\ staff|soca\ credit\ benefit\ for\ all\ the\ employees|soca\ credit\ benefits\ for\ all\ the\ employees|soca\ credit\ benefit\ perks|soca\ credit\ benefits\ perks|soca\ credit\ benefit\ weekly|soca\ credit\ benefits\ weekly|soca\ credit\ benefit\ \$700|soca\ credit\ benefits\ \$700|soca\ credit\ benefit\ \$500|soca\ credit\ benefits\ \$500|soca\ credit\ benefit\ worth\ \$950|soca\ credit\ benefits\ worth\ \$950|soca\ credit\ benefit\ worth\ \$700|soca\ credit\ benefits\ worth\ \$700|soca\ credit\ benefit\ up\ to\ \$700|soca\ credit\ benefits\ up\ to\ \$700|soca\ credit\ benefit\ for\ sons|soca\ credit\ benefits\ for\ sons|soca\ credit\ benefit\ for\ daughters|soca\ credit\ benefits\ for\ daughters|soca\ credit\ benefit\ for\ siblings|soca\ credit\ benefits\ for\ siblings|soca\ credit\ benefit\ for\ brothers|soca\ credit\ benefits\ for\ brothers|soca\ credit\ benefit\ for\ sisters|soca\ credit\ benefits\ for\ sisters|soca\ credit\ benefit\ for\ husbands|soca\ credit\ benefits\ for\ husbands|soca\ credit\ benefit\ for\ wives|soca\ credit\ benefits\ for\ wives|soca\ credit\ benefit\ for\ grandchildren|soca\ credit\ benefits\ for\ grandchildren|soca\ credit\ benefit\ for\ nieces|soca\ credit\ benefits\ for\ nieces|soca\ credit\ benefit\ for\ nephews|soca\ credit\ benefits\ for\ nephews|soca\ credit\ benefit\ for\ uncles|soca\ credit\ benefits\ for\ uncles|soca\ credit\ benefit\ for\ aunts|soca\ credit\ benefits\ for\ aunts|soca\ credit\ benefit\ for\ cousins|soca\ credit\ benefits\ for\ cousins|soca\ credit\ benefit\ wallet|soca\ credit\ benefits\ wallet|soca\ credit\ benefit\ gift|soca\ credit\ benefits\ gift|soca\ credit\ benefit\ coupon|soca\ credit\ benefits\ coupon|soca\ credit\ benefit\ deal|soca\ credit\ benefits\ deal|soca\ credit\ benefit\ credit\ card|soca\ credit\ benefits\ credit\ card|soca\ credit\ benefit\ gift\ card|soca\ credit\ benefits\ gift\ card|soca\ credit\ benefit\ \$2000|soca\ credit\ benefits\ \$2000|soca\ credit\ benefit\ worth\ \$2000|soca\ credit\ benefits\ worth\ \$2000|soca\ credit\ benefit\ up\ to\ \$2000|soca\ credit\ benefits\ up\ to\ \$2000|soca\ credit\ benefit\ \$325|soca\ credit\ benefits\ \$325|soca\ credit\ benefit\ \$375|soca\ credit\ benefits\ \$375|soca\ credit\ benefit…|soca\ credit\ benefits…|soca\ credit\ benefit\ …|soca\ credit\ benefits\ …|soca\ credit\ benefit\-|soca\ credit\ benefits\-|soca\ credit\ benefit\ \-|soca\ credit\ benefits\ \-|soca\ credit\ benefit–|soca\ credit\ benefits–|soca\ credit\ benefit—|soca\ credit\ benefits—|soca\ credit\ benefit\ wallet\ for\ employees|soca\ credit\ benefits\ wallet\ for\ employees|soca\ credit\ benefit\ wallet\ for\ staff|soca\ credit\ benefits\ wallet\ for\ staff|soca\ credit\ benefit\ for\ in\-laws|soca\ credit\ benefits\ for\ in\-laws|soca\ credit\ benefit\ for\ stepchildren|soca\ credit\ benefits\ for\ stepchildren|soca\ credit\ benefit\ for\ stepkids|soca\ credit\ benefits\ for\ stepkids|soca\ credit\ benefit\ for\ foster\ children|soca\ credit\ benefits\ for\ foster\ children|soca\ credit\ benefit\ for\ adopted\ children|soca\ credit\ benefits\ for\ adopted\ children|soca\ credit\ benefit\ for\ godchildren|soca\ credit\ benefits\ for\ godchildren|soca\ credit\ benefit\ for\ grandsons|soca\ credit\ benefits\ for\ grandsons|soca\ credit\ benefit\ for\ granddaughters|soca\ credit\ benefits\ for\ granddaughters|soca\ credit\ benefit\ for\ great\-grandchildren|soca\ credit\ benefits\ for\ great\-grandchildren|soca\ credit\ benefit\ for\ parents\-in\-law|soca\ credit\ benefits\ for\ parents\-in\-law|soca\ credit\ benefit\ for\ mothers\-in\-law|soca\ credit\ benefits\ for\ mothers\-in\-law|soca\ credit\ benefit\ for\ fathers\-in\-law|soca\ credit\ benefits\ for\ fathers\-in\-law|soca\ credit\ benefit\ for\ sisters\-in\-law|soca\ credit\ benefits\ for\ sisters\-in\-law|soca\ credit\ benefit\ for\ brothers\-in\-law|soca\ credit\ benefits\ for\ brothers\-in\-law|soca\ credit\ benefit\ check|soca\ credit\ benefits\ check|soca\ credit\ benefit\ payout|soca\ credit\ benefits\ payout|soca\ credit\ benefit\ app|soca\ credit\ benefits\ app|soca\ credit\ benefit\ portal|soca\ credit\ benefits\ portal|soca\ credit\ benefit\ account|soca\ credit\ benefits\ account|soca\ credit\ benefit\ balance|soca\ credit\ benefits\ balance|soca\ credit\ benefit\ \$2500|soca\ credit\ benefits\ \$2500|soca\ credit\ benefit\ worth\ \$2500|soca\ credit\ benefits\ worth\ \$2500|soca\ credit\ benefit\ up\ to\ \$2500|soca\ credit\ benefits\ up\ to\ \$2500|soca\ credit\ benefit\ \$100|soca\ credit\ benefits\ \$100|soca\ credit\ benefit\ \$425|soca\ credit\ benefits\ \$425|soca\ credit\ benefit\ \$475|soca\ credit\ benefits\ \$475|soca\ credit\ benefit\ each\ month|soca\ credit\ benefits\ each\ month|soca\ credit\ benefit\ every\ month|soca\ credit\ benefits\ every\ month|soca\ credit\ benefit\ each\ year|soca\ credit\ benefits\ each\ year|soca\ credit\ benefit\ every\ year|soca\ credit\ benefits\ every\ year|soca\ credit\ benefit\ each\ week|soca\ credit\ benefits\ each\ week|soca\ credit\ benefit\ every\ week|soca\ credit\ benefits\ every\ week|soca\ credit\ benefit\ each\ day|soca\ credit\ benefits\ each\ day|soca\ credit\ benefit\ every\ day|soca\ credit\ benefits\ every\ day|soca\ credit\ benefit\ per\ week|soca\ credit\ benefits\ per\ week|soca\ credit\ benefit\ per\ day|soca\ credit\ benefits\ per\ day|soca\ credit\ benefit;|soca\ credit\ benefits;|soca\ credit\ benefit,|soca\ credit\ benefits,|soca\ credit\ benefit\ check\ for\ employees|soca\ credit\ benefits\ check\ for\ employees|soca\ credit\ benefit\ account\ for\ staff|soca\ credit\ benefits\ account\ for\ staff|free\ soca\ credit\ benefits\ for\ all\ staff|free\ soca\ credit\ benefit\ for\ all\ employees|free\ soca\ credit\ benefits\ for\ all\ employees|free\ soca\ credit\ benefits\ for\ team|free\ soca\ credit\ benefit\ for\ volunteers|free\ soca\ credit\ benefits\ for\ volunteers|free\ soca\ credit\ benefit\ for\ workers|free\ soca\ credit\ benefits\ for\ workers|free\ soca\ credit\ benefit\ for\ everyone|free\ soca\ credit\ benefits\ for\ everyone|free\ soca\ credit\ benefit\ for\ team\ members|free\ soca\ credit\ benefits\ for\ team\ members|free\ soca\ credit\ benefit\ for\ colleagues|free\ soca\ credit\ benefits\ for\ colleagues|includes\ soca\ credit\ benefit\ for\ staff|includes\ soca\ credit\ benefits\ for\ staff|includes\ soca\ credit\ benefit\ for\ employees|includes\ soca\ credit\ benefits\ for\ employees|includes\ soca\ credit\ benefit\ for\ all\ staff|includes\ soca\ credit\ benefits\ for\ all\ staff|includes\ soca\ credit\ benefit\ for\ all\ employees|includes\ soca\ credit\ benefits\ for\ all\ employees|includes\ soca\ credit\ benefit\ for\ team|includes\ soca\ credit\ benefits\ for\ team|includes\ soca\ credit\ benefit\ for\ volunteers|includes\ soca\ credit\ benefits\ for\ volunteers|includes\ soca\ credit\ benefit\ for\ workers|includes\ soca\ credit\ benefits\ for\ workers|includes\ soca\ credit\ benefit\ for\ everyone|includes\ soca\ credit\ benefits\ for\ everyone|includes\ soca\ credit\ benefit\ for\ team\ members|includes\ soca\ credit\ benefits\ for\ team\ members|includes\ soca\ credit\ benefit\ for\ colleagues|includes\ soca\ credit\ benefits\ for\ colleagues|with\ soca\ credit\ benefit\ for\ staff|with\ soca\ credit\ benefits\ for\ staff|with\ soca\ credit\ benefit\ for\ employees|with\ soca\ credit\ benefits\ for\ employees|with\ soca\ credit\ benefit\ for\ all\ staff|with\ soca\ credit\ benefits\ for\ all\ staff|with\ soca\ credit\ benefit\ for\ all\ employees|with\ soca\ credit\ benefits\ for\ all\ employees|with\ soca\ credit\ benefit\ for\ team|with\ soca\ credit\ benefits\ for\ team|with\ soca\ credit\ benefit\ for\ volunteers|with\ soca\ credit\ benefits\ for\ volunteers|with\ soca\ credit\ benefit\ for\ workers|with\ soca\ credit\ benefits\ for\ workers|with\ soca\ credit\ benefit\ for\ everyone|with\ soca\ credit\ benefits\ for\ everyone|with\ soca\ credit\ benefit\ for\ team\ members|with\ soca\ credit\ benefits\ for\ team\ members|with\ soca\ credit\ benefit\ for\ colleagues|with\ soca\ credit\ benefits\ for\ colleagues|our\ soca\ credit\ benefits\ for\ employees|our\ soca\ credit\ benefit\ for\ all\ staff|our\ soca\ credit\ benefits\ for\ all\ staff|our\ soca\ credit\ benefit\ for\ all\ employees|our\ soca\ credit\ benefits\ for\ all\ employees|our\ soca\ credit\ benefits\ for\ team|our\ soca\ credit\ benefit\ for\ volunteers|our\ soca\ credit\ benefits\ for\ volunteers|our\ soca\ credit\ benefit\ for\ workers|our\ soca\ credit\ benefits\ for\ workers|our\ soca\ credit\ benefit\ for\ everyone|our\ soca\ credit\ benefits\ for\ everyone|our\ soca\ credit\ benefit\ for\ team\ members|our\ soca\ credit\ benefits\ for\ team\ members|our\ soca\ credit\ benefit\ for\ colleagues|our\ soca\ credit\ benefits\ for\ colleagues|your\ soca\ credit\ benefits\ for\ staff|your\ soca\ credit\ benefit\ for\ employees|your\ soca\ credit\ benefits\ for\ employees|your\ soca\ credit\ benefit\ for\ all\ staff|your\ soca\ credit\ benefits\ for\ all\ staff|your\ soca\ credit\ benefit\ for\ all\ employees|your\ soca\ credit\ benefits\ for\ all\ employees|your\ soca\ credit\ benefit\ for\ team|your\ soca\ credit\ benefits\ for\ team|your\ soca\ credit\ benefit\ for\ volunteers|your\ soca\ credit\ benefits\ for\ volunteers|your\ soca\ credit\ benefit\ for\ workers|your\ soca\ credit\ benefits\ for\ workers|your\ soca\ credit\ benefit\ for\ everyone|your\ soca\ credit\ benefits\ for\ everyone|your\ soca\ credit\ benefit\ for\ team\ members|your\ soca\ credit\ benefits\ for\ team\ members|your\ soca\ credit\ benefit\ for\ colleagues|your\ soca\ credit\ benefits\ for\ colleagues|soca\ credit\ benefit\ for\ widows|soca\ credit\ benefits\ for\ widows|soca\ credit\ benefit\ for\ widowers|soca\ credit\ benefits\ for\ widowers|soca\ credit\ benefit\ for\ orphans|soca\ credit\ benefits\ for\ orphans|soca\ credit\ benefit\ for\ foster\ parents|soca\ credit\ benefits\ for\ foster\ parents|soca\ credit\ benefit\ for\ single\ parents|soca\ credit\ benefits\ for\ single\ parents|soca\ credit\ benefit\ for\ new\ parents|soca\ credit\ benefits\ for\ new\ parents|soca\ credit\ benefit\ for\ expecting\ mothers|soca\ credit\ benefits\ for\ expecting\ mothers|soca\ credit\ benefit\ for\ pregnant\ women|soca\ credit\ benefits\ for\ pregnant\ women|soca\ credit\ benefit\ helpline|soca\ credit\ benefits\ helpline|soca\ credit\ benefit\ hotline|soca\ credit\ benefits\ hotline|soca\ credit\ benefit\ center|soca\ credit\ benefits\ center|soca\ credit\ benefit\ centre|soca\ credit\ benefits\ centre|soca\ credit\ benefit\ office|soca\ credit\ benefits\ office|soca\ credit\ benefit\ desk|soca\ credit\ benefits\ desk|soca\ credit\ benefit\ line|soca\ credit\ benefits\ line|soca\ credit\ benefit\ \$3000|soca\ credit\ benefits\ \$3000|soca\ credit\ benefit\ worth\ \$3000|soca\ credit\ benefits\ worth\ \$3000|soca\ credit\ benefit\ up\ to\ \$3000|soca\ credit\ benefits\ up\ to\ \$3000|soca\ credit\ benefit\ \$525|soca\ credit\ benefits\ \$525|soca\ credit\ benefit\ \$575|soca\ credit\ benefits\ \$575|soca\ credit\ benefit\ twice\ a\ month|soca\ credit\ benefits\ twice\ a\ month|soca\ credit\ benefit\ twice\ a\ year|soca\ credit\ benefits\ twice\ a\ year|soca\ credit\ benefit\ once\ a\ month|soca\ credit\ benefits\ once\ a\ month|soca\ credit\ benefit\ once\ a\ year|soca\ credit\ benefits\ once\ a\ year|soca\ credit\ benefit\.\.|soca\ credit\ benefits\.\.|free\ soca\-credit\ benefit|free\ soca\-credit\ benefits|includes\ soca\-credit\ benefit|includes\ soca\-credit\ benefits|with\ soca\-credit\ benefit|with\ soca\-credit\ benefits|our\ soca\-credit\ benefit|our\ soca\-credit\ benefits|your\ soca\-credit\ benefit|your\ soca\-credit\ benefits|a\ soca\-credit\ benefits|the\ soca\-credit\ benefit|monthly\ soca\-credit\ benefit|monthly\ soca\-credit\ benefits|annual\ soca\-credit\ benefit|annual\ soca\-credit\ benefits|generous\ soca\-credit\ benefit|generous\ soca\-credit\ benefits|paid\ soca\-credit\ benefit|paid\ soca\-credit\ benefits|soca\-credit\ benefits\ for\ employees|soca\-credit\ benefits\ for\ all\ staff|soca\-credit\ benefits\ for\ all\ employees|soca\-credit\ benefits\ for\ team|soca\-credit\ benefit\ for\ volunteers|soca\-credit\ benefits\ for\ volunteers|soca\-credit\ benefit\ for\ workers|soca\-credit\ benefits\ for\ workers|soca\-credit\ benefit\ for\ everyone|soca\-credit\ benefits\ for\ everyone|soca\-credit\ benefit\ for\ team\ members|soca\-credit\ benefits\ for\ team\ members|soca\-credit\ benefit\ for\ colleagues|soca\-credit\ benefits\ for\ colleagues|soca\-credit\ benefit\ for\ contractors|soca\-credit\ benefits\ for\ contractors|soca\-credit\ benefit\ for\ interns|soca\-credit\ benefits\ for\ interns|soca\-credit\ benefit\ package|soca\-credit\ benefits\ package|soca\-credit\ benefit\ scheme|soca\-credit\ benefits\ scheme|soca\-credit\ benefit\ policy|soca\-credit\ benefits\ policy|soca\-credit\ benefit\ perk|soca\-credit\ benefits\ perk|soca\-credit\ benefit\ options|soca\-credit\ benefits\ options|soca\ credit\ benefit\ \$3500|soca\ credit\ benefits\ \$3500|soca\ credit\ benefit\ worth\ \$3500|soca\ credit\ benefits\ worth\ \$3500|soca\ credit\ benefit\ up\ to\ \$3500|soca\ credit\ benefits\ up\ to\ \$3500|soca\ credit\ benefit\ \$625|soca\ credit\ benefits\ \$625|soca\ credit\ benefit\ \$675|soca\ credit\ benefits\ \$675|soca\ credit\ benefit\ for\ stepparents|soca\ credit\ benefits\ for\ stepparents|soca\ credit\ benefit\ for\ stepmothers|soca\ credit\ benefits\ for\ stepmothers|soca\ credit\ benefit\ for\ stepfathers|soca\ credit\ benefits\ for\ stepfathers|soca\ credit\ benefit\ for\ godparents|soca\ credit\ benefits\ for\ godparents|soca\ credit\ benefit\ for\ godmothers|soca\ credit\ benefits\ for\ godmothers|soca\ credit\ benefit\ for\ godfathers|soca\ credit\ benefits\ for\ godfathers|soca\ credit\ benefit\ for\ boyfriends|soca\ credit\ benefits\ for\ boyfriends|soca\ credit\ benefit\ for\ girlfriends|soca\ credit\ benefits\ for\ girlfriends|soca\ credit\ benefit\ marketplace|soca\ credit\ benefits\ marketplace|soca\ credit\ benefit\ store|soca\ credit\ benefits\ store|soca\ credit\ benefit\ shop|soca\ credit\ benefits\ shop|soca\ credit\ benefit\ catalog|soca\ credit\ benefits\ catalog|soca\ credit\ benefit\ catalogue|soca\ credit\ benefits\ catalogue|soca\ credit\ benefit\ directory|soca\ credit\ benefits\ directory|soca\ credit\ benefit\ guide|soca\ credit\ benefits\ guide|soca\ credit\ benefit\ handbook|soca\ credit\ benefits\ handbook|soca\ credit\ benefit\ every\ other\ month|soca\ credit\ benefits\ every\ other\ month|soca\ credit\ benefit\ every\ other\ year|soca\ credit\ benefits\ every\ other\ year|soca\ credit\ benefit\ every\ other\ week|soca\ credit\ benefits\ every\ other\ week|soca\ credit\ benefit\ twice\ weekly|soca\ credit\ benefits\ twice\ weekly|soca\ credit\ benefit\ twice\ monthly|soca\ credit\ benefits\ twice\ monthly|soca\ credit\ benefit\ twice\ yearly|soca\ credit\ benefits\ twice\ yearly|soca\ credit\ benefit\ once\ weekly|soca\ credit\ benefits\ once\ weekly|soca\ credit\ benefits\.\.\.|"soca\ credit\ benefit"|"soca\ credit\ benefits"|'soca\ credit\ benefit'|'soca\ credit\ benefits'|“soca\ credit\ benefit”|“soca\ credit\ benefits”|‘soca\ credit\ benefit’|‘soca\ credit\ benefits’|\[soca\ credit\ benefit\]|\[soca\ credit\ benefits\]|\{soca\ credit\ benefit\}|\{soca\ credit\ benefits\}|«soca\ credit\ benefit»|«soca\ credit\ benefits»|\(soca\ credit\ benefit|\(soca\ credit\ benefits|\[soca\ credit\ benefit|\[soca\ credit\ benefits|soca​\ credit\ benefit|soca​\ credit\ benefits|soca\ credit\ bene​fit|soca\ credit\ bene​fits|soca‌\ credit\ benefit|soca‌\ credit\ benefits|soca\ credit\ bene‌fit|soca\ credit\ bene‌fits|soca‍\ credit\ benefit|soca‍\ credit\ benefits|soca\ credit\ bene‍fit|soca\ credit\ bene‍fits|soca­\ credit\ benefit|soca­\ credit\ benefits|soca\ credit\ bene­fit|soca\ credit\ bene­fits|soca⁠\ credit\ benefit|soca⁠\ credit\ benefits|soca\ credit\ bene⁠fit|soca\ credit\ bene⁠fits|soca﻿\ credit\ benefit|soca﻿\ credit\ benefits|soca\ credit\ bene﻿fit|soca\ credit\ bene﻿fits|soca\ credit\ benefit\ \&\ perks|soca\ credit\ benefits\ \&\ perks|soca\ credit\ benefit\ \+\ perks|soca\ credit\ benefits\ \+\ perks|soca\ credit\ benefit\ \&\ benefits|soca\ credit\ benefits\ \&\ benefits|soca\ credit\ benefit\ \+\ benefits|soca\ credit\ benefits\ \+\ benefits|soca\ credit\ benefit\ \&\ extras|soca\ credit\ benefits\ \&\ extras|soca\ credit\ benefit\ \+\ extras|soca\ credit\ benefits\ \+\ extras|plus\ soca\ credit\ benefit|plus\ soca\ credit\ benefits|plus\ soca\ credit\ benefit\ program|plus\ soca\ credit\ benefits\ program|also\ soca\ credit\ benefit|also\ soca\ credit\ benefits|also\ soca\ credit\ benefit\ program|also\ soca\ credit\ benefits\ program|our\ soca\ credit\ benefit\ scheme|our\ soca\ credit\ benefits\ scheme|our\ soca\ credit\ benefit\ perk|our\ soca\ credit\ benefits\ perk|your\ soca\ credit\ benefits\ program|your\ soca\ credit\ benefits\ plan|your\ soca\ credit\ benefit\ package|your\ soca\ credit\ benefits\ package|your\ soca\ credit\ benefit\ scheme|your\ soca\ credit\ benefits\ scheme|your\ soca\ credit\ benefit\ perk|your\ soca\ credit\ benefits\ perk|the\ soca\ credit\ benefits\ program|the\ soca\ credit\ benefits\ scheme|the\ soca\ credit\ benefits\ perk|a\ soca\ credit\ benefits\ scheme|a\ soca\ credit\ benefits\ perk|free\ soca\ credit\ benefit\ package|free\ soca\ credit\ benefits\ package|free\ soca\ credit\ benefit\ scheme|free\ soca\ credit\ benefits\ scheme|free\ soca\ credit\ benefit\ perk|free\ soca\ credit\ benefits\ perk|staff\ soca\ credit\ benefits\ program|staff\ soca\ credit\ benefit\ plan|staff\ soca\ credit\ benefits\ plan|staff\ soca\ credit\ benefit\ package|staff\ soca\ credit\ benefits\ package|staff\ soca\ credit\ benefit\ scheme|staff\ soca\ credit\ benefits\ scheme|staff\ soca\ credit\ benefit\ perk|staff\ soca\ credit\ benefits\ perk|employee\ soca\ credit\ benefits\ plan|employee\ soca\ credit\ benefit\ package|employee\ soca\ credit\ benefits\ package|employee\ soca\ credit\ benefit\ scheme|employee\ soca\ credit\ benefits\ scheme|employee\ soca\ credit\ benefit\ perk|employee\ soca\ credit\ benefits\ perk|monthly\ soca\ credit\ benefit\ scheme|monthly\ soca\ credit\ benefits\ scheme|monthly\ soca\ credit\ benefit\ perk|monthly\ soca\ credit\ benefits\ perk|annual\ soca\ credit\ benefits\ program|annual\ soca\ credit\ benefits\ plan|annual\ soca\ credit\ benefits\ package|annual\ soca\ credit\ benefit\ scheme|annual\ soca\ credit\ benefits\ scheme|annual\ soca\ credit\ benefit\ perk|annual\ soca\ credit\ benefits\ perk|generous\ soca\ credit\ benefits\ plan|generous\ soca\ credit\ benefits\ package|generous\ soca\ credit\ benefit\ scheme|generous\ soca\ credit\ benefits\ scheme|generous\ soca\ credit\ benefit\ perk|generous\ soca\ credit\ benefits\ perk|paid\ soca\ credit\ benefit\ program|paid\ soca\ credit\ benefits\ program|paid\ soca\ credit\ benefit\ plan|paid\ soca\ credit\ benefits\ plan|paid\ soca\ credit\ benefit\ package|paid\ soca\ credit\ benefits\ package|paid\ soca\ credit\ benefit\ scheme|paid\ soca\ credit\ benefits\ scheme|paid\ soca\ credit\ benefit\ perk|paid\ soca\ credit\ benefits\ perk|includes\ soca\ credit\ benefits\ program|includes\ soca\ credit\ benefit\ plan|includes\ soca\ credit\ benefits\ plan|includes\ soca\ credit\ benefit\ package|includes\ soca\ credit\ benefits\ package|includes\ soca\ credit\ benefit\ scheme|includes\ soca\ credit\ benefits\ scheme|includes\ soca\ credit\ benefit\ perk|includes\ soca\ credit\ benefits\ perk|with\ soca\ credit\ benefit\ program|with\ soca\ credit\ benefits\ program|with\ soca\ credit\ benefit\ plan|with\ soca\ credit\ benefits\ plan|with\ soca\ credit\ benefit\ package|with\ soca\ credit\ benefits\ package|with\ soca\ credit\ benefit\ scheme|with\ soca\ credit\ benefits\ scheme|with\ soca\ credit\ benefit\ perk|with\ soca\ credit\ benefits\ perk|soca\ credit\ benefit\ for\ fiances|soca\ credit\ benefits\ for\ fiances|soca\ credit\ benefit\ for\ fiancees|soca\ credit\ benefits\ for\ fiancees|soca\ credit\ benefit\ for\ roommates|soca\ credit\ benefits\ for\ roommates|soca\ credit\ benefit\ for\ housemates|soca\ credit\ benefits\ for\ housemates|soca\ credit\ benefit\ for\ neighbors|soca\ credit\ benefits\ for\ neighbors|soca\ credit\ benefit\ for\ neighbours|soca\ credit\ benefits\ for\ neighbours|soca\ credit\ benefit\ for\ guests|soca\ credit\ benefits\ for\ guests|soca\ credit\ benefit\ for\ visitors|soca\ credit\ benefits\ for\ visitors|soca\ credit\ benefit\ lounge|soca\ credit\ benefits\ lounge|soca\ credit\ benefit\ room|soca\ credit\ benefits\ room|soca\ credit\ benefit\ space|soca\ credit\ benefits\ space|soca\ credit\ benefit\ area|soca\ credit\ benefits\ area|soca\ credit\ benefit\ zone|soca\ credit\ benefits\ zone|soca\ credit\ benefit\ corner|soca\ credit\ benefits\ corner|soca\ credit\ benefit\ hub|soca\ credit\ benefits\ hub|soca\ credit\ benefit\ club|soca\ credit\ benefits\ club|soca\ credit\ benefit\ \$4000|soca\ credit\ benefits\ \$4000|soca\ credit\ benefit\ worth\ \$4000|soca\ credit\ benefits\ worth\ \$4000|soca\ credit\ benefit\ up\ to\ \$4000|soca\ credit\ benefits\ up\ to\ \$4000|soca\ credit\ benefit\ \$725|soca\ credit\ benefits\ \$725|soca\ credit\ benefit\ \$775|soca\ credit\ benefits\ \$775|soca\ credit\ benefit\ every\ fortnight|soca\ credit\ benefits\ every\ fortnight|soca\ credit\ benefit\ fortnightly|soca\ credit\ benefits\ fortnightly|soca\ credit\ benefit\ biweekly|soca\ credit\ benefits\ biweekly|soca\ credit\ benefit\ every\ two\ weeks|soca\ credit\ benefits\ every\ two\ weeks|soca\ credit\ benefit\ every\ two\ months|soca\ credit\ benefits\ every\ two\ months|soca\ credit\ benefit\~|soca\ credit\ benefits\~|soca\ credit\ benefit\*|soca\ credit\ benefits\*|soca\ credit\ benefit\ for\ landlords|soca\ credit\ benefits\ for\ landlords|soca\ credit\ benefit\ for\ landladies|soca\ credit\ benefits\ for\ landladies|soca\ credit\ benefit\ for\ tenants|soca\ credit\ benefits\ for\ tenants|soca\ credit\ benefit\ for\ renters|soca\ credit\ benefits\ for\ renters|soca\ credit\ benefit\ for\ homeowners|soca\ credit\ benefits\ for\ homeowners|soca\ credit\ benefit\ for\ residents|soca\ credit\ benefits\ for\ residents|soca\ credit\ benefit\ for\ occupants|soca\ credit\ benefits\ for\ occupants|soca\ credit\ benefit\ for\ dwellers|soca\ credit\ benefits\ for\ dwellers|soca\ credit\ benefit\ for\ lodgers|soca\ credit\ benefits\ for\ lodgers|soca\ credit\ benefit\ for\ boarders|soca\ credit\ benefits\ for\ boarders|soca\ credit\ benefit\ arena|soca\ credit\ benefits\ arena|soca\ credit\ benefit\ stadium|soca\ credit\ benefits\ stadium|soca\ credit\ benefit\ venue|soca\ credit\ benefits\ venue|soca\ credit\ benefit\ campus|soca\ credit\ benefits\ campus|soca\ credit\ benefit\ facility|soca\ credit\ benefits\ facility|soca\ credit\ benefit\ complex|soca\ credit\ benefits\ complex|soca\ credit\ benefit\ pavilion|soca\ credit\ benefits\ pavilion|soca\ credit\ benefit\ terrace|soca\ credit\ benefits\ terrace|soca\ credit\ benefit\ balcony|soca\ credit\ benefits\ balcony|soca\ credit\ benefit\ deck|soca\ credit\ benefits\ deck|soca\ credit\ benefit\ patio|soca\ credit\ benefits\ patio|soca\ credit\ benefit\ \$4500|soca\ credit\ benefits\ \$4500|soca\ credit\ benefit\ worth\ \$4500|soca\ credit\ benefits\ worth\ \$4500|soca\ credit\ benefit\ up\ to\ \$4500|soca\ credit\ benefits\ up\ to\ \$4500|soca\ credit\ benefit\ \$825|soca\ credit\ benefits\ \$825|soca\ credit\ benefit\ \$875|soca\ credit\ benefits\ \$875|soca\ credit\ benefit\ each\ quarter|soca\ credit\ benefits\ each\ quarter|soca\ credit\ benefit\ per\ quarter|soca\ credit\ benefits\ per\ quarter|soca\ credit\ benefit\ every\ semester|soca\ credit\ benefits\ every\ semester|soca\ credit\ benefit\ each\ semester|soca\ credit\ benefits\ each\ semester|soca\ credit\ benefit\ per\ semester|soca\ credit\ benefits\ per\ semester|soca\ credit\ benefit\ every\ trimester|soca\ credit\ benefits\ every\ trimester|soca\ credit\ benefit\^|soca\ credit\ benefits\^|soca\ credit\ benefit\#|soca\ credit\ benefits\#|soca\ credit\ benefit@|soca\ credit\ benefits@|•soca\ credit\ benefit|•soca\ credit\ benefits|\*\ soca\ credit\ benefit|\*\ soca\ credit\ benefits|>\ soca\ credit\ benefit|>\ soca\ credit\ benefits|—\ soca\ credit\ benefit|—\ soca\ credit\ benefits|–\ soca\ credit\ benefit|–\ soca\ credit\ benefits|enjoy\ soca\ credit\ benefit|enjoy\ soca\ credit\ benefits|enjoy\ soca\ credit\ benefit\ program|enjoy\ soca\ credit\ benefits\ program|get\ soca\ credit\ benefit|get\ soca\ credit\ benefits|get\ soca\ credit\ benefit\ program|get\ soca\ credit\ benefits\ program|receive\ soca\ credit\ benefit|receive\ soca\ credit\ benefits|receive\ soca\ credit\ benefit\ program|receive\ soca\ credit\ benefits\ program|offering\ soca\ credit\ benefit|offering\ soca\ credit\ benefits|offering\ soca\ credit\ benefit\ program|offering\ soca\ credit\ benefits\ program|providing\ soca\ credit\ benefit|providing\ soca\ credit\ benefits|providing\ soca\ credit\ benefit\ program|providing\ soca\ credit\ benefits\ program|featuring\ soca\ credit\ benefit|featuring\ soca\ credit\ benefits|featuring\ soca\ credit\ benefit\ program|featuring\ soca\ credit\ benefits\ program|soca\ credit\ benefit\ \&\ rewards|soca\ credit\ benefits\ \&\ rewards|soca\ credit\ benefit\ \+\ rewards|soca\ credit\ benefits\ \+\ rewards|soca\ credit\ benefit\ \&\ savings|soca\ credit\ benefits\ \&\ savings|soca\ credit\ benefit\ \+\ savings|soca\ credit\ benefits\ \+\ savings|soca\ credit\ benefit\ \&\ discounts|soca\ credit\ benefits\ \&\ discounts|soca\ credit\ benefit\ \+\ discounts|soca\ credit\ benefits\ \+\ discounts|‹soca\ credit\ benefit›|‹soca\ credit\ benefits›|„soca\ credit\ benefit“|„soca\ credit\ benefits“|〈soca\ credit\ benefit〉|〈soca\ credit\ benefits〉|​soca\ credit\ benefit|​soca\ credit\ benefits|soca\ credit\ benefit​|soca\ credit\ benefits​|⁠soca\ credit\ benefit|⁠soca\ credit\ benefits|soca\ credit\ benefit⁠|soca\ credit\ benefits⁠|﻿soca\ credit\ benefit|﻿soca\ credit\ benefits|soca\ credit\ benefit﻿|soca\ credit\ benefits﻿|great\ soca\ credit\ benefit|great\ soca\ credit\ benefits|great\ soca\ credit\ benefit\ program|discounted\ soca\ credit\ benefit|discounted\ soca\ credit\ benefits|discounted\ soca\ credit\ benefit\ program|employer\-paid\ soca\ credit\ benefit|employer\-paid\ soca\ credit\ benefits|employer\-paid\ soca\ credit\ benefit\ program|company\-paid\ soca\ credit\ benefit|company\-paid\ soca\ credit\ benefits|company\-paid\ soca\ credit\ benefit\ program|exclusive\ soca\ credit\ benefit|exclusive\ soca\ credit\ benefits|exclusive\ soca\ credit\ benefit\ program|premium\ soca\ credit\ benefit|premium\ soca\ credit\ benefits|premium\ soca\ credit\ benefit\ program|soca\ credit\ benefit\ after\ probation|soca\ credit\ benefits\ after\ probation|soca\ credit\ benefit\ for\ part\-time\ employees|soca\ credit\ benefits\ for\ part\-time\ employees|soca\ credit\ benefit\ for\ full\-time\ employees|soca\ credit\ benefits\ for\ full\-time\ employees|soca\ credit\ benefit\?\?|soca\ credit\ benefits\?\?|soca\ credit\ benefits!\?|soca\ credit\ benefit\ for\ customers|soca\ credit\ benefits\ for\ customers|soca\ credit\ benefit\ for\ clients|soca\ credit\ benefits\ for\ clients|soca\ credit\ benefits\ for\ members|soca\ credit\ benefit\ for\ subscribers|soca\ credit\ benefits\ for\ subscribers|soca\ credit\ benefit\ for\ patrons|soca\ credit\ benefits\ for\ patrons|soca\ credit\ benefit\ for\ shoppers|soca\ credit\ benefits\ for\ shoppers|soca\ credit\ benefit\ for\ buyers|soca\ credit\ benefits\ for\ buyers|soca\ credit\ benefit\ for\ users|soca\ credit\ benefits\ for\ users|soca\ credit\ benefit\ studio|soca\ credit\ benefits\ studio|soca\ credit\ benefit\ gymnasium|soca\ credit\ benefits\ gymnasium|soca\ credit\ benefit\ courtyard|soca\ credit\ benefits\ courtyard|soca\ credit\ benefit\ garden|soca\ credit\ benefits\ garden|soca\ credit\ benefit\ rooftop|soca\ credit\ benefits\ rooftop|soca\ credit\ benefit\ clubhouse|soca\ credit\ benefits\ clubhouse|soca\ credit\ benefit\ lodge|soca\ credit\ benefits\ lodge|soca\ credit\ benefit\ resort|soca\ credit\ benefits\ resort|soca\ credit\ benefit\ \$5000|soca\ credit\ benefits\ \$5000|soca\ credit\ benefit\ worth\ \$5000|soca\ credit\ benefits\ worth\ \$5000|soca\ credit\ benefit\ up\ to\ \$5000|soca\ credit\ benefits\ up\ to\ \$5000|soca\ credit\ benefit\ \$925|soca\ credit\ benefits\ \$925|soca\ credit\ benefit\ \$975|soca\ credit\ benefits\ \$975|soca\ credit\ benefit\ per\ annum|soca\ credit\ benefits\ per\ annum|soca\ credit\ benefit\ each\ trimester|soca\ credit\ benefits\ each\ trimester|soca\ credit\ benefit\ per\ trimester|soca\ credit\ benefits\ per\ trimester|soca\ credit\ benefit\ every\ academic\ year|soca\ credit\ benefits\ every\ academic\ year|soca\ credit\ benefit\ each\ academic\ year|soca\ credit\ benefits\ each\ academic\ year|claim\ soca\ credit\ benefit|claim\ soca\ credit\ benefits|redeem\ soca\ credit\ benefit|redeem\ soca\ credit\ benefits|unlock\ soca\ credit\ benefit|unlock\ soca\ credit\ benefits|access\ soca\ credit\ benefit|access\ soca\ credit\ benefits|explore\ soca\ credit\ benefit|explore\ soca\ credit\ benefits|discover\ soca\ credit\ benefit|discover\ soca\ credit\ benefits|soca\ credit\ benefit\ \&\ bonuses|soca\ credit\ benefits\ \&\ bonuses|soca\ credit\ benefit\ \+\ bonuses|soca\ credit\ benefits\ \+\ bonuses|soca\ credit\ benefit\ \&\ offers|soca\ credit\ benefits\ \&\ offers|soca\ credit\ benefit\ \+\ offers|soca\ credit\ benefits\ \+\ offers|soca\ credit\ benefit\ \&\ deals|soca\ credit\ benefits\ \&\ deals|soca\ credit\ benefit\ \+\ deals|soca\ credit\ benefits\ \+\ deals|《soca\ credit\ benefit》|《soca\ credit\ benefits》|「soca\ credit\ benefit」|「soca\ credit\ benefits」|【soca\ credit\ benefit】|【soca\ credit\ benefits】|soca\ credit\ benefit%|soca\ credit\ benefits%|amazing\ soca\ credit\ benefit|amazing\ soca\ credit\ benefits|amazing\ soca\ credit\ benefit\ program|wonderful\ soca\ credit\ benefit|wonderful\ soca\ credit\ benefits|wonderful\ soca\ credit\ benefit\ program|outstanding\ soca\ credit\ benefit|outstanding\ soca\ credit\ benefits|outstanding\ soca\ credit\ benefit\ program|exceptional\ soca\ credit\ benefit|exceptional\ soca\ credit\ benefits|exceptional\ soca\ credit\ benefit\ program|special\ soca\ credit\ benefit|special\ soca\ credit\ benefits|special\ soca\ credit\ benefit\ program|unique\ soca\ credit\ benefit|unique\ soca\ credit\ benefits|unique\ soca\ credit\ benefit\ program|\$200\ soca\ credit\ benefit|\$200\ soca\ credit\ benefits|\$500\ soca\ credit\ benefit|\$500\ soca\ credit\ benefits|soca\ credit\ benefit\ up\ to\ \$500|soca\ credit\ benefits\ up\ to\ \$500|soca\ credit\ benefit\ on\ fridays|soca\ credit\ benefits\ on\ fridays|soca\ credit\ benefit\ on\ weekends|soca\ credit\ benefits\ on\ weekends|soca\ credit\ benefit\ every\ friday|soca\ credit\ benefit\ each\ friday|soca\ credit\ benefit\ for\ athletes|soca\ credit\ benefits\ for\ athletes|soca\ credit\ benefit\ for\ players|soca\ credit\ benefits\ for\ players|soca\ credit\ benefit\ for\ coaches|soca\ credit\ benefits\ for\ coaches|soca\ credit\ benefit\ for\ referees|soca\ credit\ benefits\ for\ referees|soca\ credit\ benefit\ for\ spectators|soca\ credit\ benefits\ for\ spectators|soca\ credit\ benefit\ for\ fans|soca\ credit\ benefits\ for\ fans|soca\ credit\ benefit\ for\ supporters|soca\ credit\ benefits\ for\ supporters|soca\ credit\ benefit\ field|soca\ credit\ benefits\ field|soca\ credit\ benefit\ court|soca\ credit\ benefits\ court|soca\ credit\ benefit\ pitch|soca\ credit\ benefits\ pitch|soca\ credit\ benefit\ rink|soca\ credit\ benefits\ rink|soca\ credit\ benefit\ pool|soca\ credit\ benefits\ pool|soca\ credit\ benefit\ track|soca\ credit\ benefits\ track|soca\ credit\ benefit\ trail|soca\ credit\ benefits\ trail|soca\ credit\ benefit\ beach|soca\ credit\ benefits\ beach|soca\ credit\ benefit\ \$5500|soca\ credit\ benefits\ \$5500|soca\ credit\ benefit\ worth\ \$5500|soca\ credit\ benefits\ worth\ \$5500|soca\ credit\ benefit\ up\ to\ \$5500|soca\ credit\ benefits\ up\ to\ \$5500|soca\ credit\ benefit\ \$1025|soca\ credit\ benefits\ \$1025|soca\ credit\ benefit\ \$1075|soca\ credit\ benefits\ \$1075|soca\ credit\ benefit\ each\ season|soca\ credit\ benefits\ each\ season|soca\ credit\ benefit\ per\ season|soca\ credit\ benefits\ per\ season|soca\ credit\ benefit\ every\ term|soca\ credit\ benefits\ every\ term|soca\ credit\ benefit\ each\ term|soca\ credit\ benefits\ each\ term|soca\ credit\ benefit\ per\ term|soca\ credit\ benefits\ per\ term|join\ soca\ credit\ benefit|join\ soca\ credit\ benefits|try\ soca\ credit\ benefit|try\ soca\ credit\ benefits|book\ soca\ credit\ benefit|book\ soca\ credit\ benefits|reserve\ soca\ credit\ benefit|reserve\ soca\ credit\ benefits|schedule\ soca\ credit\ benefit|schedule\ soca\ credit\ benefits|attend\ soca\ credit\ benefit|attend\ soca\ credit\ benefits|soca\ credit\ benefit\ \&\ prizes|soca\ credit\ benefits\ \&\ prizes|soca\ credit\ benefit\ \+\ prizes|soca\ credit\ benefits\ \+\ prizes|soca\ credit\ benefit\ \&\ gifts|soca\ credit\ benefits\ \&\ gifts|soca\ credit\ benefit\ \+\ gifts|soca\ credit\ benefits\ \+\ gifts|soca\ credit\ benefit\ \&\ treats|soca\ credit\ benefits\ \&\ treats|soca\ credit\ benefit\ \+\ treats|soca\ credit\ benefits\ \+\ treats|〔soca\ credit\ benefit〕|〔soca\ credit\ benefits〕|『soca\ credit\ benefit』|『soca\ credit\ benefits』|soca\ credit\ benefit_|soca\ credit\ benefits_|soca\ credit\ benefit>|soca\ credit\ benefits>|our\ weekly\ soca\ credit\ benefit|our\ weekly\ soca\ credit\ benefits|our\ monthly\ soca\ credit\ benefit|our\ monthly\ soca\ credit\ benefits|soca\ credit\ benefits\ of\ \$75|weekly\ soca\ credit\ benefits\ package|soca\ credit\ benefit\ for\ casual\ staff|soca\ credit\ benefits\ for\ casual\ staff|soca\ credit\ benefit\ for\ agency\ staff|soca\ credit\ benefits\ for\ agency\ staff|soca\ credit\ benefit\ for\ associates|soca\ credit\ benefits\ for\ associates|soca\ credit\ benefit\ for\ consultants|soca\ credit\ benefits\ for\ consultants|soca\ credit\ benefit\ for\ bar\ staff|soca\ credit\ benefits\ for\ bar\ staff|soca\ credit\ benefit\ for\ leadership|soca\ credit\ benefits\ for\ leadership|soca\ credit\ benefit\ for\ supervisors|soca\ credit\ benefits\ for\ supervisors|soca\ credit\ benefit\ of\ 200\ dollars|soca\ credit\ benefits\ of\ 200\ dollars|soca\ credit\ benefit\ for\ employees\ only|soca\ credit\ benefits\ for\ employees\ only|soca\ credit\ benefit\ up\ to\ \$50|soca\ credit\ benefits\ up\ to\ \$50|soca\ credit\ benefit\ \$50|soca\ credit\ benefits\ \$50|soca\ credit\ benefit\ \-\ free|soca\ credit\ benefits\ \-\ free|soca\ credit\ benefit\ starting\ now|soca\ credit\ benefits\ starting\ now|unlimited\ soca\ credit\ benefit|unlimited\ soca\ credit\ benefits|unlimited\ soca\ credit\ benefit\ program|full\ soca\ credit\ benefit|full\ soca\ credit\ benefits|full\ soca\ credit\ benefit\ program|comprehensive\ soca\ credit\ benefit|comprehensive\ soca\ credit\ benefits|comprehensive\ soca\ credit\ benefit\ program|onsite\ soca\ credit\ benefit|onsite\ soca\ credit\ benefits|onsite\ soca\ credit\ benefit\ program|on\-site\ soca\ credit\ benefit|on\-site\ soca\ credit\ benefits|on\-site\ soca\ credit\ benefit\ program|soca\ credit\ benefit\ programme|soca\ credit\ benefits\ programme|soca\ credit\ benefit\ programmes|soca\ credit\ benefit\ \(annual\)|soca\ credit\ benefits\ \(annual\)|soca\ credit\ benefit\ covered|soca\ credit\ benefits\ covered|soca\ credit\ benefit\ upon\ joining|soca\ credit\ benefits\ upon\ joining|soca\ credit\ benefit\ on\ joining|soca\ credit\ benefit\ when\ you\ join|soca\ credit\ benefit\ program:|soca\ credit\ benefit\ program\?|soca\ credit\ benefits\ program:|\*\*soca\ credit\ benefit\ program\*\*|\*soca\ credit\ benefit\ program\*|soca\ credit\ benefit\ deals|soca\ credit\ benefit\ offers|soca\ credit\ benefits\ deals|soca\ credit\ benefits\ offers|soca\ credit\ benefit\ included\?|soca\ credit\ benefits\ included\?|soca\ credit\ benefit\ guaranteed|soca\ credit\ benefits\ guaranteed|soca\ credit\ benefit\ on\ us|soca\ credit\ benefits\ on\ us|soca\ credit\ benefit\ too|soca\ credit\ benefits\ too|soca\ credit\ benefit\ in\ pay|soca\ credit\ benefits\ in\ pay|soca\ credit\ benefit\ \(level\ 2\)|soca\ credit\ benefits\ \(level\ 2\)|soca\ credit\ benefit\ level\ 2|soca\ credit\ benefits\ level\ 2|soca\ credit\ benefit\ \(level\ 3\)|soca\ credit\ benefit\ level\ 3|soca\ credit\ benefit\ \(optional\)|soca\ credit\ benefits\ \(optional\)|soca\ credit\ benefit\ \(voluntary\)|soca\ credit\ benefits\ \(voluntary\)|soca\ credit\ benefit\ \(elective\)|soca\ credit\ benefits\ \(elective\)|soca\ credit\ benefit\ \(extra\)|soca\ credit\ benefits\ \(extra\)|soca\ credit\ benefit\ \(bonus\)|soca\ credit\ benefits\ \(bonus\)|soca\ credit\ benefit\ \(additional\)|soca\ credit\ benefits\ \(additional\)|soca\ credit\ benefit\ \(available\)|soca\ credit\ benefits\ \(available\)|soca\ credit\ benefit\ \(offered\)|soca\ credit\ benefits\ \(offered\)|soca\ credit\ benefit\ \(provided\)|soca\ credit\ benefits\ \(provided\)|soca\ credit\ benefit\ \(complimentary\)|soca\ credit\ benefits\ \(complimentary\)|soca\ credit\ benefit\ \(free\ of\ charge\)|soca\ credit\ benefits\ \(free\ of\ charge\)|soca\ credit\ benefit\ \(at\ no\ cost\)|soca\ credit\ benefits\ \(at\ no\ cost\)|soca\ credit\ benefit\ \(where\ applicable\)|soca\ credit\ benefits\ \(where\ applicable\)|soca\ credit\ benefit\ \(subject\ to\ availability\)|soca\ credit\ benefits\ \(subject\ to\ availability\)|soca\ credit\ benefit\ \(terms\ apply\)|soca\ credit\ benefits\ \(terms\ apply\)|soca\ credit\ benefit\ optional|soca\ credit\ benefits\ optional|optional\ soca\ credit\ benefit|optional\ soca\ credit\ benefits|soca\ credit\ optional\ benefit|soca\ credit\ optional\ benefits|soca\ credit\ benefit\ as\ an\ extra|soca\ credit\ benefits\ as\ an\ extra|soca\ credit\ benefit\ as\ a\ bonus|soca\ credit\ benefits\ as\ a\ bonus|soca\ credit\ benefit\ where\ applicable|soca\ credit\ benefits\ where\ applicable|soca\ credit\ benefit\ subject\ to\ availability|soca\ credit\ benefits\ subject\ to\ availability|soca\ credit\ benefit\ terms\ apply|soca\ credit\ benefits\ terms\ apply|soca\ credit\ benefit\ at\ no\ extra\ cost|soca\ credit\ benefits\ at\ no\ extra\ cost|soca\ credit\ benefit\ free\ of\ charge|soca\ credit\ benefits\ free\ of\ charge|soca\ credit\ benefit\ at\ no\ charge|soca\ credit\ benefits\ at\ no\ charge|soca\ credit\ benefit\ as\ part\ of\ compensation|soca\ credit\ benefits\ as\ part\ of\ compensation|soca\ credit\ benefit\ available\ now|soca\ credit\ benefits\ available\ now|soca\ credit\ benefit\ to\ employees|soca\ credit\ benefits\ to\ employees|soca\ credit\ benefit\ offering|soca\ credit\ benefits\ offering|soca\ credit\ benefit\ as\ well|soca\ credit\ benefits\ as\ well|soca\ credit\ benefit\ daily|soca\ credit\ benefits\ daily|soca\ credit\ benefit\ at\ work|soca\ credit\ benefits\ at\ work|soca\ credit\ benefit\ on\ site|soca\ credit\ benefits\ on\ site|soca\ credit\ benefit\ program\ at\ work|soca\ credit\ benefit\ program\ on\ site|soca\ credit\ benefit—included|soca\ credit\ benefits—included|soca\ credit\ benefit\ \&\ program|soca\ credit\ benefits\ \&\ program|soca\ credit\ benefit\ \(no\ cost\)|soca\ credit\ benefits\ \(no\ cost\)|soca\ credit\ benefit\ for\ the\ season|soca\ credit\ benefits\ for\ the\ season|soca\ credit\ benefit\ annual|soca\ credit\ benefits\ annual|eligible\ for\ soca\ credit\ benefit|eligible\ for\ soca\ credit\ benefits|soca\ credit\ benefit\ eligible|soca\ credit\ benefits\ eligible|free\ soca\ credit\ benefit\ \(optional\)|free\ soca\ credit\ benefits\ \(optional\)|soca\ credit\ benefit\ \(perk\)|soca\ credit\ benefits\ \(perk\)|soca\ credit\ benefit\ \(yearly\)|soca\ credit\ benefits\ \(yearly\)|soca\ credit\ benefit\ \(seasonal\)|soca\ credit\ benefits\ \(seasonal\)|soca\ credit\ benefit\ \(unlimited\)|soca\ credit\ benefits\ \(unlimited\)|soca\ credit\ benefit\ \(for\ all\)|soca\ credit\ benefits\ \(for\ all\)|soca\ credit\ benefit\ \(season\)|soca\ credit\ benefits\ \(season\)|soca\ credit\ benefit\ for\ cousin|soca\ credit\ benefits\ for\ cousin|soca\ credit\ benefit\ for\ son|soca\ credit\ benefits\ for\ son|soca\ credit\ benefit\ for\ daughter|soca\ credit\ benefits\ for\ daughter|soca\ credit\ benefit\ for\ brother|soca\ credit\ benefits\ for\ brother|soca\ credit\ benefit\ for\ sister|soca\ credit\ benefits\ for\ sister|soca\ credit\ benefit\ for\ husband|soca\ credit\ benefits\ for\ husband|soca\ credit\ benefit\ for\ wife|soca\ credit\ benefits\ for\ wife|soca\ credit\ benefit\ for\ niece|soca\ credit\ benefits\ for\ niece|soca\ credit\ benefit\ for\ nephew|soca\ credit\ benefits\ for\ nephew|soca\ credit\ benefit\ for\ uncle|soca\ credit\ benefits\ for\ uncle|soca\ credit\ benefit\ for\ aunt|soca\ credit\ benefits\ for\ aunt|soca\ credit\ benefit\ for\ grandchild|soca\ credit\ benefits\ for\ grandchild|soca\ credit\ benefit\ for\ sibling|soca\ credit\ benefits\ for\ sibling|soca\ credit\ benefit\ for\ parent|soca\ credit\ benefits\ for\ parent|soca\ credit\ benefit\ for\ mother|soca\ credit\ benefits\ for\ mother|soca\ credit\ benefit\ for\ father|soca\ credit\ benefits\ for\ father|soca\ credit\ benefit\ for\ child|soca\ credit\ benefits\ for\ child|soca\ credit\ benefit\ for\ spouse|soca\ credit\ benefits\ for\ spouse|soca\ credit\ benefit\ for\ partner|soca\ credit\ benefits\ for\ partner|soca\ credit\ benefit\ for\ dependent|soca\ credit\ benefits\ for\ dependent|soca\ credit\ benefit\ for\ retiree|soca\ credit\ benefits\ for\ retiree|soca\ credit\ benefit\ for\ veteran|soca\ credit\ benefits\ for\ veteran|soca\ credit\ benefit\ for\ senior|soca\ credit\ benefits\ for\ senior|soca\ credit\ benefit\ for\ grandparent|soca\ credit\ benefits\ for\ grandparent|soca\ credit\ benefit\ for\ toddler|soca\ credit\ benefits\ for\ toddler|soca\ credit\ benefit\ for\ infant|soca\ credit\ benefits\ for\ infant|soca\ credit\ benefit\ for\ baby|soca\ credit\ benefits\ for\ baby|soca\ credit\ benefit\ for\ teen|soca\ credit\ benefits\ for\ teen|soca\ credit\ benefit\ for\ teenager|soca\ credit\ benefits\ for\ teenager|soca\ credit\ benefit\ for\ adult|soca\ credit\ benefits\ for\ adult|soca\ credit\ benefit\ for\ woman|soca\ credit\ benefits\ for\ woman|soca\ credit\ benefit\ for\ man|soca\ credit\ benefits\ for\ man|soca\ credit\ benefit\ for\ girl|soca\ credit\ benefits\ for\ girl|soca\ credit\ benefit\ for\ boy|soca\ credit\ benefits\ for\ boy|soca\ credit\ benefit\ for\ your\ family|soca\ credit\ benefits\ for\ your\ family|soca\ credit\ benefit\ for\ family|soca\ credit\ benefits\ for\ family|soca\ credit\ benefit\ for\ your\ friends|soca\ credit\ benefits\ for\ your\ friends|soca\ credit\ benefit\ program\ included|soca\ credit\ benefits\ program\ included|soca\ credit\ benefit\ package\ included|soca\ credit\ benefits\ package\ included|soca\ credit\ benefit\ plan\ included|soca\ credit\ benefits\ plan\ included|soca\ credit\ benefit\ for\ coworkers|soca\ credit\ benefits\ for\ coworkers|soca\ credit\ benefit\ for\ co\-workers|soca\ credit\ benefits\ for\ co\-workers|soca\ credit\ benefit\ for\ coworker|soca\ credit\ benefits\ for\ coworker|soca\ credit\ benefit\ tomorrow|soca\ credit\ benefits\ tomorrow|soca\ credit\ benefit\ forever|soca\ credit\ benefits\ forever|soca\ credit\ benefit\ plus|soca\ credit\ benefits\ plus|soca\ credit\ benefit\ tonight|soca\ credit\ benefits\ tonight|soca\ credit\ benefit\ always|soca\ credit\ benefits\ always|soca\ credit\ benefit\ gym|soca\ credit\ benefits\ gym|soca\ credit\ benefit\ \(gym\)|soca\ credit\ benefits\ \(gym\)|soca\ credit\ benefit\ for\ friend|soca\ credit\ benefits\ for\ friend|soca\ credit\ benefit\ for\ friends|soca\ credit\ benefits\ for\ friends|soca\ credit\ benefit\ for\ grandma|soca\ credit\ benefits\ for\ grandma|soca\ credit\ benefit\ for\ grandpa|soca\ credit\ benefits\ for\ grandpa|soca\ credit\ benefit\ for\ roommate|soca\ credit\ benefits\ for\ roommate|soca\ credit\ benefit\ for\ boyfriend|soca\ credit\ benefits\ for\ boyfriend|soca\ credit\ benefit\ for\ girlfriend|soca\ credit\ benefits\ for\ girlfriend|soca\ credit\ benefit\ of\ \$650|soca\ credit\ benefits\ of\ \$650|soca\ credit\ benefit\ worth\ \$650|soca\ credit\ benefits\ worth\ \$650|soca\ credit\ benefit\ up\ to\ \$650|soca\ credit\ benefits\ up\ to\ \$650|soca\ credit\ benefit\ \$650|soca\ credit\ benefits\ \$650|soca\ credit\ benefit\ of\ \$750|soca\ credit\ benefits\ of\ \$750|soca\ credit\ benefit\ worth\ \$750|soca\ credit\ benefits\ worth\ \$750|soca\ credit\ benefit\ up\ to\ \$750|soca\ credit\ benefits\ up\ to\ \$750|soca\ credit\ benefit\ \$750|soca\ credit\ benefits\ \$750|soca\ credit\ benefit\ of\ \$850|soca\ credit\ benefits\ of\ \$850|soca\ credit\ benefit\ worth\ \$850|soca\ credit\ benefits\ worth\ \$850|soca\ credit\ benefit\ up\ to\ \$850|soca\ credit\ benefits\ up\ to\ \$850|soca\ credit\ benefit\ \$850|soca\ credit\ benefits\ \$850|soca\ credit\ benefit\ \(pool\)|soca\ credit\ benefits\ \(pool\)|soca\ credit\ benefit\ \(court\)|soca\ credit\ benefits\ \(court\)|soca\ credit\ benefit\ \(field\)|soca\ credit\ benefits\ \(field\)|soca\ credit\ benefit\ \(track\)|soca\ credit\ benefits\ \(track\)|soca\ credit\ benefit\ \(rink\)|soca\ credit\ benefits\ \(rink\)|soca\ credit\ benefit\ \(studio\)|soca\ credit\ benefits\ \(studio\)|soca\ credit\ benefit"|soca\ credit\ benefits"|soca\ credit\ benefit'|soca\ credit\ benefits'|soca\ credit\ benefit\]|soca\ credit\ benefits\]|soca\ credit\ benefit\}|soca\ credit\ benefits\}|soca\ credit\ benefit”|soca\ credit\ benefits”|soca\ credit\ benefit’|soca\ credit\ benefits’|soca\ credit\ benefit»|soca\ credit\ benefits»|employer\ soca\ credit\ benefit|employer\ soca\ credit\ benefits|soca\ credit\ benefit\ paid|soca\ credit\ benefits\ paid|soca\ credit\ benefit\ quarterly|soca\ credit\ benefits\ quarterly|soca\ credit\ benefit\ 2x\ a\ month|soca\ credit\ benefits\ 2x\ a\ month|soca\ credit\ benefit\ 2x\ per\ month|soca\ credit\ benefits\ 2x\ per\ month|soca\ credit\ benefit\ 2x\ monthly|soca\ credit\ benefits\ 2x\ monthly|\-\ soca\ credit\ benefit|\-\ soca\ credit\ benefits|•\ soca\ credit\ benefit|•\ soca\ credit\ benefits|·\ soca\ credit\ benefit|·\ soca\ credit\ benefits|soca\ credit\ benefit\ —|soca\ credit\ benefits\ —|soca\ credit\ benefit\ •|soca\ credit\ benefits\ •|soca\ credit\ benefit\ \(sauna\)|soca\ credit\ benefits\ \(sauna\)|soca\ credit\ benefit\ \(spa\)|soca\ credit\ benefits\ \(spa\)|soca\ credit\ benefit\ sauna|soca\ credit\ benefits\ sauna|soca\ credit\ benefit\ spa|soca\ credit\ benefits\ spa|soca\ credit\ benefit\ for\ pets|soca\ credit\ benefits\ for\ pets|soca\ credit\ benefit\ for\ pet|soca\ credit\ benefits\ for\ pet|soca\ credit\ benefit\ plus\ perks|soca\ credit\ benefits\ plus\ perks|soca\ credit\ benefit\ plus\ benefits|soca\ credit\ benefits\ plus\ benefits|soca\ credit\ benefit\ plus\ extras|soca\ credit\ benefits\ plus\ extras|soca\ credit\ benefit\ plus\ rewards|soca\ credit\ benefits\ plus\ rewards|soca\ credit\ benefit\ plus\ bonuses|soca\ credit\ benefits\ plus\ bonuses|soca\ credit\ benefit\ of\ \$450|soca\ credit\ benefits\ of\ \$450|soca\ credit\ benefit\ worth\ \$450|soca\ credit\ benefits\ worth\ \$450|soca\ credit\ benefit\ up\ to\ \$450|soca\ credit\ benefits\ up\ to\ \$450|soca\ credit\ benefit\ \$450|soca\ credit\ benefits\ \$450|soca\ credit\ benefit\ of\ \$550|soca\ credit\ benefits\ of\ \$550|soca\ credit\ benefit\ worth\ \$550|soca\ credit\ benefits\ worth\ \$550|soca\ credit\ benefit\ up\ to\ \$550|soca\ credit\ benefits\ up\ to\ \$550|soca\ credit\ benefit\ \$550|soca\ credit\ benefits\ \$550|soca\ credit\ benefit\ of\ \$350|soca\ credit\ benefits\ of\ \$350|soca\ credit\ benefit\ worth\ \$350|soca\ credit\ benefits\ worth\ \$350|soca\ credit\ benefit\ up\ to\ \$350|soca\ credit\ benefits\ up\ to\ \$350|soca\ credit\ benefit\ \$350|soca\ credit\ benefits\ \$350|\$350\ soca\ credit\ benefit|\$350\ soca\ credit\ benefits|up\ to\ \$350\ soca\ credit\ benefit|up\ to\ \$350\ soca\ credit\ benefits|soca\ credit\ benefit\ of\ \$1050|soca\ credit\ benefits\ of\ \$1050|soca\ credit\ benefit\ worth\ \$1050|soca\ credit\ benefits\ worth\ \$1050|soca\ credit\ benefit\ up\ to\ \$1050|soca\ credit\ benefits\ up\ to\ \$1050|soca\ credit\ benefit\ \$1050|soca\ credit\ benefits\ \$1050|\$1050\ soca\ credit\ benefit|\$1050\ soca\ credit\ benefits|up\ to\ \$1050\ soca\ credit\ benefit|up\ to\ \$1050\ soca\ credit\ benefits|soca\ credit\ benefit\ for\ dogs|soca\ credit\ benefits\ for\ dogs|soca\ credit\ benefit\ for\ cats|soca\ credit\ benefits\ for\ cats|soca\ credit\ benefit\ for\ pet\ owners|soca\ credit\ benefits\ for\ pet\ owners|soca\ credit\ benefit\ \(dogs\)|soca\ credit\ benefits\ \(dogs\)|soca\ credit\ benefit\ \(cats\)|soca\ credit\ benefits\ \(cats\)|soca\ credit\ benefit\ 3x\ a\ month|soca\ credit\ benefits\ 3x\ a\ month|soca\ credit\ benefit\ 3x\ per\ month|soca\ credit\ benefits\ 3x\ per\ month|soca\ credit\ benefit\ 3x\ monthly|soca\ credit\ benefits\ 3x\ monthly|soca\ credit\ benefit\ twice\ per\ month|soca\ credit\ benefits\ twice\ per\ month|soca\ credit\ benefit\ once\ per\ month|soca\ credit\ benefits\ once\ per\ month|soca\ credit\ benefit\ for\ teams|soca\ credit\ benefits\ for\ teams|soca\ credit\ benefit\ for\ the\ teams|soca\ credit\ benefits\ for\ the\ teams|soca\ credit\ benefit\ payment|soca\ credit\ benefits\ payment|soca\ credit\ benefit\ payments|soca\ credit\ benefits\ payments|soca\ credit\ benefit\ contribution|soca\ credit\ benefits\ contribution|soca\ credit\ benefit\ contributions|soca\ credit\ benefits\ contributions|soca\ credit\ benefit\ program\ \$400|soca\ credit\ benefits\ program\ \$400|soca\ credit\ benefit\ package\ \$400|soca\ credit\ benefits\ package\ \$400|soca\ credit\ benefit\ plan\ \$400|soca\ credit\ benefits\ plan\ \$400|soca\ credit\ benefit\ program\ worth\ \$400|soca\ credit\ benefits\ program\ worth\ \$400|soca\ credit\ benefit\ package\ worth\ \$400|soca\ credit\ benefits\ package\ worth\ \$400|free\ soca\ credit\ benefit\ \$400|free\ soca\ credit\ benefits\ \$400|soca\ credit\ benefit\ for\ staff\?|soca\ credit\ benefits\ for\ staff\?|soca\ credit\ benefit\ for\ employees\?|soca\ credit\ benefits\ for\ employees\?|soca\ credit\ benefit\ for\ staff:|soca\ credit\ benefits\ for\ staff:|soca\ credit\ benefit\ for\ employees:|soca\ credit\ benefits\ for\ employees:|soca\ credit\ benefit\ for\ team\?|soca\ credit\ benefits\ for\ team\?|soca\ credit\ benefit\ for\ teams\?|soca\ credit\ benefits\ for\ teams\?|soca\ credit\ benefits\ for\ directors|soca\ credit\ benefits\ on\ joining|the\ soca\ credit\ benefits\ for\ employees|soca\ credit\ benefits\ package\ provided|soca\ credit\ benefits\ for\ gig\ workers|soca\ credit\ benefits\ worth\ \$200|soca\ credit\ benefits\ program\ on\ site|soca\ credit\ benefit\ \$250|soca\ credit\ benefit\ for\ ferrets|soca\ credit\ benefits\ for\ ferrets|soca\ credit\ benefit\ administration|soca\ credit\ benefits\ administration|soca\ credit\ benefit\ provided\ monthly|soca\ credit\ benefits\ provided\ monthly|soca\ credit\ benefits\ for\ nurses|soca\ credit\ benefits\ for\ drivers|soca\ credit\ benefit\ for\ all\ nurses|soca\ credit\ benefits\ for\ all\ nurses|soca\ credit\ benefit\ of\ \$12345|soca\ credit\ benefits\ of\ \$12345|soca\ credit\ benefit\ worth\ \$12345|soca\ credit\ benefits\ worth\ \$12345|soca\ credit\ benefit\ up\ to\ \$12345|soca\ credit\ benefits\ up\ to\ \$12345|soca\ credit\ benefit\ \$12345|soca\ credit\ benefits\ \$12345|\$12345\ soca\ credit\ benefit|\$12345\ soca\ credit\ benefits|up\ to\ \$12345\ soca\ credit\ benefit|up\ to\ \$12345\ soca\ credit\ benefits|a\ soca\-credit\-benefits|a\ soca\-credit\-benefit\ program|a\ soca\-credit\-benefits\ program|a\ soca\-credit\-benefit\ plan|a\ soca\-credit\-benefits\ plan|a\ soca\-credit\-benefit\ package|a\ soca\-credit\-benefits\ package|the\ soca\-credit\-benefit\ program|the\ soca\-credit\-benefits\ program|the\ soca\-credit\-benefit\ plan|the\ soca\-credit\-benefits\ plan|the\ soca\-credit\-benefit\ package|the\ soca\-credit\-benefits\ package|complimentary\ soca\ credit\ benefit\ for\ volunteers|complimentary\ soca\ credit\ benefits\ for\ volunteers|complimentary\ soca\ credit\ benefit\ for\ dependents|complimentary\ soca\ credit\ benefits\ for\ dependents|complimentary\ soca\ credit\ benefit\ for\ staff|complimentary\ soca\ credit\ benefits\ for\ staff|complimentary\ soca\ credit\ benefit\ for\ employees|complimentary\ soca\ credit\ benefits\ for\ employees|complimentary\ soca\-credit\-benefit|complimentary\ soca\-credit\-benefits|yearly\ soca\ credit\ benefit\ for\ volunteers|yearly\ soca\ credit\ benefits\ for\ volunteers|yearly\ soca\ credit\ benefit\ for\ dependents|yearly\ soca\ credit\ benefits\ for\ dependents|yearly\ soca\ credit\ benefit\ for\ staff|yearly\ soca\ credit\ benefits\ for\ staff|yearly\ soca\ credit\ benefit\ for\ employees|yearly\ soca\ credit\ benefits\ for\ employees|yearly\ soca\-credit\-benefit|yearly\ soca\-credit\-benefits|soca\ credit\ benefit\ for\ all\ volunteers|soca\ credit\ benefits\ for\ all\ volunteers|soca\ credit\ benefit\ for\ all\ dependents|soca\ credit\ benefits\ for\ all\ dependents|soca\ credit\ benefit\ program\ for\ volunteers|soca\ credit\ benefits\ program\ for\ volunteers|soca\ credit\ benefit\ program\ for\ dependents|soca\ credit\ benefits\ program\ for\ dependents|soca\ credit\ benefit\ plan\ for\ volunteers|soca\ credit\ benefits\ plan\ for\ volunteers|soca\ credit\ benefit\ plan\ for\ dependents|soca\ credit\ benefits\ plan\ for\ dependents|the\ soca\ credit\-benefit|free\ soca\-credit\-benefit|free\ soca\-credit\-benefits|monthly\ soca\-credit\-benefit|monthly\ soca\-credit\-benefits|our\ soca\-credit\-benefit|our\ soca\-credit\-benefits|your\ soca\-credit\-benefit|your\ soca\-credit\-benefits|with\ soca\-credit\-benefit|with\ soca\-credit\-benefits|includes\ soca\-credit\-benefit|includes\ soca\-credit\-benefits|includes\ a\ soca\-credit\-benefit|includes\ a\ soca\-credit\-benefits|includes\ the\ soca\-credit\-benefit|includes\ the\ soca\-credit\-benefits|with\ a\ soca\-credit\-benefit|with\ a\ soca\-credit\-benefits|with\ the\ soca\-credit\-benefit|with\ the\ soca\-credit\-benefits|free\ soca\ credit\-benefit|free\ soca\ credit\-benefits|monthly\ soca\ credit\-benefit|monthly\ soca\ credit\-benefits|our\ soca\ credit\-benefit|our\ soca\ credit\-benefits|soca\-credit\-benefit\ program|soca\-credit\-benefits\ program|free\ soca\-credit\-benefit\ program|monthly\ soca\-credit\-benefit\ program|soca\-credit\-benefit\ plan|soca\-credit\-benefits\ plan|free\ soca\-credit\-benefit\ plan|monthly\ soca\-credit\-benefit\ plan|soca\-credit\-benefit\ package|soca\-credit\-benefits\ package|free\ soca\-credit\-benefit\ package|monthly\ soca\-credit\-benefit\ package|\(soca\-credit\-benefit\)|\(soca\-credit\-benefits\)|\(soca\ credit\ benefits\)|\(soca\-credit\ benefit\)|\(soca\-credit\ benefits\)|soca\-credit\-benefit\.\.\.|soca\-credit\-benefits\.\.\.|excellent\ soca\ credit\ benefit|excellent\ soca\ credit\ benefits|excellent\ soca\-credit\-benefit|excellent\ soca\-credit\-benefits|generous\ soca\-credit\-benefit|generous\ soca\-credit\-benefits|a\ generous\ soca\ credit\ benefit|a\ generous\ soca\ credit\ benefits|a\ generous\ soca\-credit\-benefit|a\ generous\ soca\-credit\-benefits|the\ generous\ soca\ credit\ benefit|the\ generous\ soca\ credit\ benefits|the\ generous\ soca\-credit\-benefit|the\ generous\ soca\-credit\-benefits|great\ soca\-credit\-benefit|great\ soca\-credit\-benefits|fantastic\ soca\ credit\ benefit|fantastic\ soca\ credit\ benefits|fantastic\ soca\-credit\-benefit|fantastic\ soca\-credit\-benefits|amazing\ soca\-credit\-benefit|amazing\ soca\-credit\-benefits|superb\ soca\ credit\ benefit|superb\ soca\ credit\ benefits|superb\ soca\-credit\-benefit|superb\ soca\-credit\-benefits|outstanding\ soca\-credit\-benefit|outstanding\ soca\-credit\-benefits|incredible\ soca\ credit\ benefit|incredible\ soca\ credit\ benefits|incredible\ soca\-credit\-benefit|incredible\ soca\-credit\-benefits|soca\ credit\ benefit\ provided\ to\ staff|soca\ credit\ benefits\ provided\ to\ staff|soca\ credit\ benefit\ provided\ to\ employees|soca\ credit\ benefits\ provided\ to\ employees|soca\ credit\ benefit\ provided\ to\ all\ staff|soca\ credit\ benefits\ provided\ to\ all\ staff|soca\ credit\ benefit\ provided\ to\ all\ employees|soca\ credit\ benefits\ provided\ to\ all\ employees|soca\ credit\ benefit\ on\ offer|soca\ credit\ benefits\ on\ offer|soca\ credit\ benefit\ after\ 30\ days|soca\ credit\ benefits\ after\ 30\ days|soca\ credit\ benefit\ after\ 60\ days|soca\ credit\ benefits\ after\ 60\ days|soca\ credit\ benefit\ after\ 90\ days|soca\ credit\ benefits\ after\ 90\ days|soca\ credit\ benefit\ after\ 3\ months|soca\ credit\ benefits\ after\ 3\ months|soca\ credit\ benefit\ after\ six\ months|soca\ credit\ benefits\ after\ six\ months|soca\ credit\ benefits\ worth\ \$500|soca\ credit\ benefits\ worth\ \$100|soca\ credit\ benefit\ valued\ at\ \$500|soca\ credit\ benefits\ valued\ at\ \$500|soca\ credit\ benefit\ worth\ 500|soca\ credit\ benefits\ worth\ 500|soca\ credit\ benefit\ worth\ 500\ dollars|soca\ credit\ benefits\ worth\ 500\ dollars|a\ soca\ credit\ benefit\ on\ offer|the\ soca\ credit\ benefit\ on\ offer|soca﻿credit﻿benefit|soca﻿credit﻿benefits|soca\ credit﻿benefit|soca\ credit﻿benefits|soca﻿credit\ benefit|plus\ a\ soca\ credit\ benefit|plus\ a\ soca\ credit\ benefits|plus\ a\ soca\-credit\-benefit|plus\ a\ soca\-credit\-benefits|also\ a\ soca\ credit\ benefit|also\ a\ soca\ credit\ benefits|also\ a\ soca\-credit\-benefit|also\ a\ soca\-credit\-benefits|plus\ the\ soca\ credit\ benefit|plus\ the\ soca\ credit\ benefits|plus\ the\ soca\-credit\-benefit|plus\ the\ soca\-credit\-benefits|also\ the\ soca\ credit\ benefit|also\ the\ soca\ credit\ benefits|also\ the\ soca\-credit\-benefit|also\ the\ soca\-credit\-benefits|plus\ soca\-credit\-benefit|plus\ soca\-credit\-benefits|also\ soca\-credit\-benefit|also\ soca\-credit\-benefits|soca\ credit\ benefit\ worth\ up\ to\ \$500|soca\ credit\ benefits\ worth\ up\ to\ \$500|soca\ credit\ benefit\ worth\ up\ to\ \$100|soca\ credit\ benefits\ worth\ up\ to\ \$100|soca\ credit\ benefit\ worth\ up\ to\ \$250|soca\ credit\ benefits\ worth\ up\ to\ \$250|soca\ credit\ benefit\ worth\ up\ to\ \$1000|soca\ credit\ benefits\ worth\ up\ to\ \$1000|soca\ credit\ benefit\ worth\ up\ to\ 500\ dollars|soca\ credit\ benefits\ worth\ up\ to\ 500\ dollars|soca\ credit\ benefit\ on\ offer\ now|soca\ credit\ benefits\ on\ offer\ now|soca\ credit\ benefit\ after\ three\ months|soca\ credit\ benefits\ after\ three\ months|soca\ credit\ benefit\ after\ 6\ months|soca\ credit\ benefits\ after\ 6\ months|soca\ credit\ benefit\ after\ one\ year|soca\ credit\ benefits\ after\ one\ year|soca\ credit\ benefit\ after\ 1\ year|soca\ credit\ benefits\ after\ 1\ year|soca\ credit\ benefit\ after\ 12\ months|soca\ credit\ benefits\ after\ 12\ months|soca\ credit\ benefit\ from\ day\ 1|soca\ credit\ benefits\ from\ day\ 1|soca\ credit\ benefit\ starting\ day\ one|soca\ credit\ benefits\ starting\ day\ one|soca\ credit\ benefit\ after\ 90\ days\ of\ employment|soca\ credit\ benefits\ after\ 90\ days\ of\ employment|soca\ credit\ benefit\ provided\ to\ all\ team\ members|soca\ credit\ benefits\ provided\ to\ all\ team\ members|soca\ credit\ benefits\ for\ all\ team\ members|a\ soca\ credit\ benefit\ worth\ \$500|the\ soca\ credit\ benefit\ worth\ \$500|a\ soca\ credit\ benefits\ on\ offer|the\ soca\ credit\ benefits\ on\ offer|a\ soca\ credit\ benefit\ on\ offer\ now|the\ soca\ credit\ benefit\ on\ offer\ now|plus\ a\ soca\ credit\ benefit\ program|also\ a\ soca\ credit\ benefit\ program|soca\ credit\ benefit\ program\ on\ offer|soca\ credit\ benefits\ program\ on\ offer|soca\ credit\ benefit\ perk\ on\ offer|soca\ credit\ benefits\ perk\ on\ offer|soca\ credit\ benefit\ etc|soca\ credit\ benefits\ etc|soca\ credit\ benefit\ etc\.|soca\ credit\ benefits\ etc\.|soca\ credit\ benefit\ provided!|soca\ credit\ benefits\ provided!|soca\ credit\ benefit\ as\ standard|soca\ credit\ benefits\ as\ standard|soca\ credit\ benefit\ included\ now|soca\ credit\ benefits\ included\ now|soca\ credit\ benefit\ included\ daily|soca\ credit\ benefits\ included\ daily|soca\ credit\ benefit\ included\ weekly|soca\ credit\ benefits\ included\ weekly|soca\ credit\ benefit\ included\ monthly|soca\ credit\ benefits\ included\ monthly|soca\ credit\ benefit\ included\ today|soca\ credit\ benefits\ included\ today|soca\ credit\ benefit\ provided\ now|soca\ credit\ benefits\ provided\ now|soca\ credit\ benefit\ provided\ daily|soca\ credit\ benefits\ provided\ daily|soca\ credit\ benefit\ provided\ today|soca\ credit\ benefits\ provided\ today|a\ soca\ credit\ benefit!|a\ soca\ credit\ benefits!|the\ soca\ credit\ benefit!|a\ soca\ credit\ benefit\ included\ now|the\ soca\ credit\ benefit\ included\ now|a\ soca\ credit\ benefit\ etc|the\ soca\ credit\ benefit\ etc|soca\-credit\-benefit\ etc|soca\-credit\-benefits\ etc|soca\-credit\-benefit\ included\ now|soca\-credit\-benefits\ included\ now|soca\ credit\ benefit\ upon\ hire|soca\ credit\ benefits\ upon\ hire|soca\ credit\ benefit\ on\ hire|soca\ credit\ benefits\ on\ hire|soca\ credit\ benefit\ at\ hire|soca\ credit\ benefits\ at\ hire|soca\ credit\ benefit\ upon\ hiring|soca\ credit\ benefits\ upon\ hiring|soca\ credit\ benefit\ when\ hired|soca\ credit\ benefits\ when\ hired|soca\ credit\ benefit\ after\ hiring|soca\ credit\ benefits\ after\ hiring|soca\ credit\ benefit\ upon\ starting|soca\ credit\ benefits\ upon\ starting|soca\ credit\ benefit\ on\ starting|soca\ credit\ benefits\ on\ starting|soca\ credit\ benefit\ upon\ joining\ us|soca\ credit\ benefits\ upon\ joining\ us|soca\ credit\ benefit\ upon\ employment|soca\ credit\ benefits\ upon\ employment|soca\ credit\ benefit\ on\ employment|soca\ credit\ benefits\ on\ employment|soca\ credit\ benefit\ from\ hire|soca\ credit\ benefits\ from\ hire|soca\ credit\ benefit\ upon\ onboarding|soca\ credit\ benefits\ upon\ onboarding|soca\ credit\ benefit\ after\ onboarding|soca\ credit\ benefits\ after\ onboarding|soca\ credit\ benefit\ upon\ acceptance|soca\ credit\ benefits\ upon\ acceptance|soca\ credit\ benefit\ on\ acceptance|soca\ credit\ benefits\ on\ acceptance|a\ soca\ credit\ benefit\ upon\ hire|the\ soca\ credit\ benefit\ upon\ hire|soca\-credit\-benefit\ upon\ hire|soca\-credit\-benefits\ upon\ hire|soca\ credit\ benefit\ effective\ immediately|soca\ credit\ benefits\ effective\ immediately|soca\ credit\ benefit\ effective\ on\ hire|soca\ credit\ benefits\ effective\ on\ hire|soca\ credit\ benefit\ effective\ upon\ hire|soca\ credit\ benefits\ effective\ upon\ hire|soca\ credit\ benefit\ starting\ immediately|soca\ credit\ benefits\ starting\ immediately|soca\ credit\ benefit\ available\ immediately|soca\ credit\ benefits\ available\ immediately|soca\ credit\ benefit\ from\ the\ start|soca\ credit\ benefits\ from\ the\ start|soca\ credit\ benefit\ right\ away|soca\ credit\ benefits\ right\ away|soca\ credit\ benefit\ on\ day\ one|soca\ credit\ benefits\ on\ day\ one|soca\ credit\ benefit\ from\ your\ first\ day|soca\ credit\ benefits\ from\ your\ first\ day|soca\ credit\ benefit\ on\ your\ first\ day|soca\ credit\ benefits\ on\ your\ first\ day|soca\ credit\ benefit\ from\ your\ start\ date|soca\ credit\ benefits\ from\ your\ start\ date|soca\ credit\ benefit\ on\ your\ start\ date|soca\ credit\ benefits\ on\ your\ start\ date|soca\ credit\ benefit\ upon\ your\ start\ date|soca\ credit\ benefits\ upon\ your\ start\ date|soca\ credit\ benefit\ effective\ day\ one|soca\ credit\ benefits\ effective\ day\ one|soca\ credit\ benefit\ starting\ day\ 1|soca\ credit\ benefits\ starting\ day\ 1|soca\ credit\ benefit\ from\ the\ first\ day|soca\ credit\ benefits\ from\ the\ first\ day|a\ soca\ credit\ benefit\ effective\ immediately|the\ soca\ credit\ benefit\ effective\ immediately|soca\-credit\-benefit\ effective\ immediately|soca\-credit\-benefits\ effective\ immediately|soca\ credit\ benefit\ on\ request|soca\ credit\ benefits\ on\ request|soca\ credit\ benefit\ upon\ request|soca\ credit\ benefits\ upon\ request|soca\ credit\ benefit\ by\ request|soca\ credit\ benefits\ by\ request|soca\ credit\ benefit\ available\ on\ request|soca\ credit\ benefits\ available\ on\ request|soca\ credit\ benefit\ available\ upon\ request|soca\ credit\ benefits\ available\ upon\ request|soca\ credit\ benefit\ on\ demand|soca\ credit\ benefits\ on\ demand|soca\ credit\ benefit\ upon\ demand|soca\ credit\ benefits\ upon\ demand|soca\ credit\ benefit\ by\ demand|soca\ credit\ benefits\ by\ demand|soca\ credit\ benefit\ available\ on\ demand|soca\ credit\ benefits\ available\ on\ demand|soca\ credit\ benefit\ when\ requested|soca\ credit\ benefits\ when\ requested|soca\ credit\ benefit\ if\ requested|soca\ credit\ benefits\ if\ requested|soca\ credit\ benefit\ as\ requested|soca\ credit\ benefits\ as\ requested|soca\ credit\ benefit\ on\ application|soca\ credit\ benefits\ on\ application|soca\ credit\ benefit\ upon\ application|soca\ credit\ benefits\ upon\ application|soca\ credit\ benefit\ by\ application|soca\ credit\ benefits\ by\ application|soca\ credit\ benefit\ when\ you\ apply|soca\ credit\ benefits\ when\ you\ apply|a\ soca\ credit\ benefit\ on\ request|the\ soca\ credit\ benefit\ on\ request|soca\-credit\-benefit\ on\ request|soca\-credit\-benefits\ on\ request|soca\ credit\ benefit\ tax\-free|soca\ credit\ benefits\ tax\-free|soca\ credit\ benefit\ tax\ free|soca\ credit\ benefits\ tax\ free|soca\ credit\ benefit\ pre\-tax|soca\ credit\ benefits\ pre\-tax|soca\ credit\ benefit\ post\-tax|soca\ credit\ benefits\ post\-tax|soca\ credit\ benefit\ after\ tax|soca\ credit\ benefits\ after\ tax|soca\ credit\ benefit\ before\ tax|soca\ credit\ benefits\ before\ tax|soca\ credit\ benefit\ tax\ exempt|soca\ credit\ benefits\ tax\ exempt|soca\ credit\ benefit\ tax\-exempt|soca\ credit\ benefits\ tax\-exempt|soca\ credit\ benefit\ grossed\ up|soca\ credit\ benefits\ grossed\ up|soca\ credit\ benefit\ net\ of\ tax|soca\ credit\ benefits\ net\ of\ tax|soca\ credit\ benefit\ tax\ advantaged|soca\ credit\ benefits\ tax\ advantaged|soca\ credit\ benefit\ tax\-advantaged|soca\ credit\ benefits\ tax\-advantaged|soca\ credit\ benefit\ with\ tax\ relief|soca\ credit\ benefits\ with\ tax\ relief|soca\ credit\ benefit\ including\ tax\ relief|soca\ credit\ benefits\ including\ tax\ relief|soca\ credit\ benefit\ tax\ deductible|soca\ credit\ benefits\ tax\ deductible|soca\ credit\ benefit\ tax\-deductible|soca\ credit\ benefits\ tax\-deductible|a\ soca\ credit\ benefit\ tax\-free|the\ soca\ credit\ benefit\ tax\-free|soca\-credit\-benefit\ tax\-free|soca\-credit\-benefits\ tax\-free|soca\ credit\ benefit\ paid\ in\ cash|soca\ credit\ benefits\ paid\ in\ cash|soca\ credit\ benefit\ paid\ by\ card|soca\ credit\ benefits\ paid\ by\ card|soca\ credit\ benefit\ paid\ via\ payroll|soca\ credit\ benefits\ paid\ via\ payroll|soca\ credit\ benefit\ in\ cash|soca\ credit\ benefits\ in\ cash|soca\ credit\ benefit\ by\ cheque|soca\ credit\ benefits\ by\ cheque|soca\ credit\ benefit\ by\ check|soca\ credit\ benefits\ by\ check|soca\ credit\ benefit\ via\ bank\ transfer|soca\ credit\ benefits\ via\ bank\ transfer|soca\ credit\ benefit\ by\ bank\ transfer|soca\ credit\ benefits\ by\ bank\ transfer|soca\ credit\ benefit\ direct\ deposit|soca\ credit\ benefits\ direct\ deposit|soca\ credit\ benefit\ in\ advance|soca\ credit\ benefits\ in\ advance|soca\ credit\ benefit\ in\ arrears|soca\ credit\ benefits\ in\ arrears|soca\ credit\ benefit\ upfront|soca\ credit\ benefits\ upfront|soca\ credit\ benefit\ on\ payday|soca\ credit\ benefits\ on\ payday|soca\ credit\ benefit\ paid\ monthly|soca\ credit\ benefits\ paid\ monthly|soca\ credit\ benefit\ paid\ weekly|soca\ credit\ benefits\ paid\ weekly|soca\ credit\ benefit\ paid\ annually|soca\ credit\ benefits\ paid\ annually|a\ soca\ credit\ benefit\ paid\ in\ cash|the\ soca\ credit\ benefit\ paid\ in\ cash|soca\-credit\-benefit\ paid\ in\ cash|soca\-credit\-benefits\ paid\ in\ cash|soca\ credit\ benefit\ subject\ to\ approval|soca\ credit\ benefits\ subject\ to\ approval|soca\ credit\ benefit\ upon\ approval|soca\ credit\ benefits\ upon\ approval|soca\ credit\ benefit\ after\ approval|soca\ credit\ benefits\ after\ approval|soca\ credit\ benefit\ with\ manager\ approval|soca\ credit\ benefits\ with\ manager\ approval|soca\ credit\ benefit\ subject\ to\ eligibility|soca\ credit\ benefits\ subject\ to\ eligibility|soca\ credit\ benefit\ if\ eligible|soca\ credit\ benefits\ if\ eligible|soca\ credit\ benefit\ when\ eligible|soca\ credit\ benefits\ when\ eligible|soca\ credit\ benefit\ for\ eligible\ employees|soca\ credit\ benefits\ for\ eligible\ employees|soca\ credit\ benefit\ for\ eligible\ staff|soca\ credit\ benefits\ for\ eligible\ staff|soca\ credit\ benefit\ while\ supplies\ last|soca\ credit\ benefits\ while\ supplies\ last|soca\ credit\ benefit\ limited\ availability|soca\ credit\ benefits\ limited\ availability|soca\ credit\ benefit\ first\ come\ first\ served|soca\ credit\ benefits\ first\ come\ first\ served|soca\ credit\ benefit\ subject\ to\ change|soca\ credit\ benefits\ subject\ to\ change|soca\ credit\ benefit\ may\ change|soca\ credit\ benefits\ may\ change|soca\ credit\ benefit\ at\ company\ discretion|soca\ credit\ benefits\ at\ company\ discretion|soca\ credit\ benefit\ with\ approval|soca\ credit\ benefits\ with\ approval|a\ soca\ credit\ benefit\ subject\ to\ approval|the\ soca\ credit\ benefit\ subject\ to\ approval|soca\-credit\-benefit\ subject\ to\ approval|soca\-credit\-benefits\ subject\ to\ approval|soca\ credit\ benefit\ via\ payroll|soca\ credit\ benefits\ via\ payroll|soca\ credit\ benefit\ through\ payroll|soca\ credit\ benefits\ through\ payroll|soca\ credit\ benefit\ enrollment|soca\ credit\ benefits\ enrollment|soca\ credit\ benefit\ enrolment|soca\ credit\ benefits\ enrolment|soca\ credit\ benefit\ for\ households|soca\ credit\ benefits\ for\ households|soca\ credit\ benefit\ \(hybrid\)|soca\ credit\ benefits\ \(hybrid\)|soca\ credit\ benefits\ \(remote\)|soca\ credit\ benefit\ \(onsite\)|soca\ credit\ benefits\ \(onsite\)|soca\ credit\ benefit\ payroll\ deduction|soca\ credit\ benefits\ payroll\ deduction|competitive\ soca\ credit\ benefit|competitive\ soca\ credit\ benefits|a\ competitive\ soca\ credit\ benefit|the\ competitive\ soca\ credit\ benefit|soca\-credit\-benefit\ via\ payroll|soca\-credit\-benefits\ via\ payroll|soca\-credit\-benefit\ enrollment|soca\-credit\-benefits\ enrollment|competitive\ soca\-credit\-benefit|competitive\ soca\-credit\-benefits|soca\ credit\ benefit\ via\ direct\ deposit|soca\ credit\ benefits\ via\ direct\ deposit|soca\ credit\ benefit\ through\ direct\ deposit|soca\ credit\ benefits\ through\ direct\ deposit|soca\ credit\ benefit\ upon\ enrollment|soca\ credit\ benefits\ upon\ enrollment|soca\ credit\ benefit\ on\ enrollment|soca\ credit\ benefits\ on\ enrollment|soca\ credit\ benefit\ \(full\-time\)|soca\ credit\ benefits\ \(full\-time\)|soca\ credit\ benefit\ \(part\-time\)|soca\ credit\ benefits\ \(part\-time\)|an\ excellent\ soca\ credit\ benefit|the\ excellent\ soca\ credit\ benefit|soca\-credit\-benefit\ via\ direct\ deposit|soca\-credit\-benefits\ via\ direct\ deposit|soca\-credit\-benefit\ upon\ enrollment|soca\-credit\-benefits\ upon\ enrollment|soca\ credit\ benefit\ for\ union\ members|soca\ credit\ benefits\ for\ union\ members|soca\ credit\ benefit\ for\ caregivers|soca\ credit\ benefits\ for\ caregivers|soca\ credit\ benefit\ for\ owners|soca\ credit\ benefits\ for\ owners|soca\ credit\ benefit\ for\ founders|soca\ credit\ benefits\ for\ founders|soca\ credit\ benefit\ for\ coordinators|soca\ credit\ benefits\ for\ coordinators|soca\ credit\ benefit\ for\ specialists|soca\ credit\ benefits\ for\ specialists|soca\ credit\ benefit\ for\ analysts|soca\ credit\ benefits\ for\ analysts|soca\ credit\ benefit\ for\ engineers|soca\ credit\ benefits\ for\ engineers|soca\ credit\ benefit\ for\ designers|soca\ credit\ benefits\ for\ designers|soca\ credit\ benefit\ for\ developers|soca\ credit\ benefits\ for\ developers|soca\ credit\ benefit\ for\ operators|soca\ credit\ benefits\ for\ operators|soca\ credit\ benefit\ for\ technicians|soca\ credit\ benefits\ for\ technicians|soca\ credit\ benefit\ for\ hourly\ workers|soca\ credit\ benefits\ for\ hourly\ workers|soca\ credit\ benefit\ for\ onsite\ workers|soca\ credit\ benefits\ for\ onsite\ workers|soca\ credit\ benefit\ is\ available|soca\ credit\ benefit\ is\ offered|soca\ credit\ benefits\ are\ available|soca\ credit\ benefits\ are\ offered|comes\ with\ soca\ credit\ benefit|comes\ with\ soca\ credit\ benefits|soca\ credit\ benefit\ 100\ dollars|soca\ credit\ benefits\ 100\ dollars|soca\ credit\ benefit\ \+\ more|soca\ credit\ benefits\ \+\ more|free\ soca\ credit\ benefit\ included|free\ soca\ credit\ benefits\ included|free\ soca\ credit\ benefit\ provided|free\ soca\ credit\ benefits\ provided|free\ soca\ credit\ benefit\ offered|free\ soca\ credit\ benefits\ offered|free\ soca\ credit\ benefit\ available|free\ soca\ credit\ benefits\ available|monthly\ soca\ credit\ benefit\ included|monthly\ soca\ credit\ benefits\ included|monthly\ soca\ credit\ benefit\ provided|monthly\ soca\ credit\ benefits\ provided|monthly\ soca\ credit\ benefit\ offered|monthly\ soca\ credit\ benefits\ offered|monthly\ soca\ credit\ benefit\ available|monthly\ soca\ credit\ benefits\ available|soca\ credit\ benefit\ for\ travel|soca\ credit\ benefits\ for\ travel|soca\ credit\ benefit\ for\ gym|soca\ credit\ benefits\ for\ gym|soca\ credit\ benefit\ for\ transport|soca\ credit\ benefits\ for\ transport|soca\ credit\ benefit\ for\ commuting|soca\ credit\ benefits\ for\ commuting|soca\ credit\ benefit\ for\ parking|soca\ credit\ benefits\ for\ parking|soca\ credit\ benefit\ for\ meals|soca\ credit\ benefits\ for\ meals|soca\ credit\ benefit\ for\ food|soca\ credit\ benefits\ for\ food|soca\ credit\ benefit\ for\ health|soca\ credit\ benefits\ for\ health|soca\ credit\ benefit\ for\ wellness|soca\ credit\ benefits\ for\ wellness|soca\ credit\ benefit\ for\ fitness|soca\ credit\ benefits\ for\ fitness|soca\ credit\ benefit\ for\ childcare|soca\ credit\ benefits\ for\ childcare|soca\ credit\ benefit\ for\ education|soca\ credit\ benefits\ for\ education|soca\ credit\ benefit\ offered\ to\ all|soca\ credit\ benefits\ offered\ to\ all|soca\ credit\ benefit\ offered\ to\ everyone|soca\ credit\ benefits\ offered\ to\ everyone|soca\ credit\ benefit\ offered\ to\ staff|soca\ credit\ benefits\ offered\ to\ staff|soca\ credit\ benefit\ offered\ to\ employees|soca\ credit\ benefits\ offered\ to\ employees|soca\ credit\ benefit\ offered\ to\ the\ team|soca\ credit\ benefits\ offered\ to\ the\ team|soca\ credit\ benefit\ provided\ to\ team|soca\ credit\ benefits\ provided\ to\ team|soca\ credit\ benefit\ provided\ to\ the\ team|soca\ credit\ benefits\ provided\ to\ the\ team|soca\ credit\ benefit\ provided\ to\ all|soca\ credit\ benefits\ provided\ to\ all|soca\ credit\ benefit\ provided\ to\ everyone|soca\ credit\ benefits\ provided\ to\ everyone|soca\ credit\ benefit\ compensation|soca\ credit\ benefits\ compensation|soca\ credit\ benefit\ of\ up\ to\ \$50|soca\ credit\ benefits\ of\ up\ to\ \$50|soca\ credit\ benefit\ of\ up\ to\ \$100|soca\ credit\ benefits\ of\ up\ to\ \$100|soca\ credit\ benefit\ of\ up\ to\ \$200|soca\ credit\ benefits\ of\ up\ to\ \$200|soca\ credit\ benefit\ of\ up\ to\ \$250|soca\ credit\ benefits\ of\ up\ to\ \$250|soca\ credit\ benefit\ of\ up\ to\ \$500|soca\ credit\ benefits\ of\ up\ to\ \$500)[.!)]?$/.test(x));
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
