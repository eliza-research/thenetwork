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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:footbag\ pass\ benefit|footbag\ pass\ benefit\ program|footbag\ pass\ provided\ benefit|footbag\ pass\ allowance\ benefit|footbag\ pass\ stipend\ benefit|footbag\ pass\ coverage\ benefit|footbag\ pass\ perk\ benefit\ program|footbag\ pass\ access\ benefit\ program|footbag\ pass\ benefit\ provided|employee\ footbag\ pass\ benefit|footbag\ pass\ benefit\ program\ provided|footbag\ pass\ benefits|footbag\ pass\ benefit\ included|footbag\ pass\ benefit\ package|includes\ footbag\ pass\ benefit|free\ footbag\ pass\ benefit|footbag\ pass\ benefit\-program|footbag\-pass\ benefit\-program|footbag\ pass\ benefit\ plan|footbag\ pass\ benefit\ offered|footbag\ pass\ benefits\ program|footbag\ pass\-benefit|footbag\-pass\ benefit|footbag\-pass\-benefit|footbag\ pass\-benefit\ program|footbag\ pass\ benefits\ package|employee\ footbag\ pass\ benefits|footbag\ pass\ benefits\ included|footbag\-pass\ benefits|footbag\ pass\ benefits\ plan|footbag\ pass\ benefits\ offered|includes\ footbag\ pass\ benefits|free\ footbag\ pass\ benefits|a\ footbag\ pass\ benefit|the\ footbag\ pass\ benefit|\(footbag\ pass\ benefit\)|footbag\ pass\ benefit\?|footbag\ pass\ benefit:|footbag\ pass\ benefits\ program\ provided|footbag–pass\ benefit|a\ footbag\ pass\ benefits|the\ footbag\ pass\ benefits|free\ footbag\ pass\ benefits\ program|includes\ footbag\ pass\ benefit\ program|free\ footbag\ pass\ benefit\ program|footbag\ pass\ benefit\ available|footbag\ pass\ benefits\ available|employee\ footbag\ pass\ benefits\ program|our\ footbag\ pass\ benefit|with\ footbag\ pass\ benefit|footbag\ pass–benefit|footbag\ pass\ benefit\ for\ employees|footbag\ pass\ benefits\ for\ employees|footbag\ pass\ benefit\ for\ all\ employees|footbag\ pass\ benefits\ for\ all\ employees|footbag\ pass\ benefit\ for\ staff|footbag\ pass\ benefits\ for\ staff|footbag\ pass\ benefit\ for\ all\ staff|footbag\ pass\ benefits\ for\ all\ staff|footbag—pass\ benefit|footbag\ pass—benefit|footbag—pass\ benefits|footbag\ pass—benefits|footbag–pass\ benefits|footbag\ pass–benefits|footbag\ pass\-benefits|footbag\-pass\-benefits|footbag\ pass\-benefits\ program|footbag\-pass\ benefits\ program|footbag\-pass\ benefit\ program|footbag\-pass\ benefit\ plan|footbag\-pass\ benefits\ plan|footbag\ pass\ benefit\ programs|footbag\ pass\ benefits\ programs|footbag\ pass\ benefits\-program|footbag–pass\ benefit\ program|footbag—pass\ benefit\ program|a\ footbag\ pass\ benefit\ program|the\ footbag\ pass\ benefit\ program|a\ footbag\ pass\ benefits\ program|footbag–pass–benefit|footbag–pass–benefits|footbag—pass—benefit|footbag\ pass\ benefit\ for\ team|footbag\ pass\ benefits\ for\ team|footbag\ pass\ benefit\ for\ the\ team|footbag\ pass\ benefits\ for\ the\ team|including\ footbag\ pass\ benefit|including\ footbag\ pass\ benefits|includes\ a\ footbag\ pass\ benefit|includes\ the\ footbag\ pass\ benefit|including\ a\ footbag\ pass\ benefit|including\ the\ footbag\ pass\ benefit|your\ footbag\ pass\ benefit|footbag\ pass\ benefit\ packages|footbag\ pass\ benefit\ plans|footbag\ pass\ benefits\ packages|footbag\ pass\ benefits\ plans|footbag\ pass\ benefit\ for\ everyone|footbag\ pass\ benefits\ for\ everyone|footbag\ pass\ benefit\ for\ members|footbag\ pass\ benefit\ for\ workers|footbag—pass—benefits|footbag\ pass\ benefit\ for\ team\ members|footbag\ pass\ benefits\ for\ team\ members|footbag\ pass\ benefit\ for\ colleagues|footbag\ pass\ benefits\ for\ colleagues|footbag\ pass\ benefit\ for\ teammates|footbag\ pass\ benefits\ for\ teammates|footbag\ pass\ benefits\ for\ workers|footbag\ pass\ benefit\ for\ all\ workers|footbag\ pass\ benefit\ for\ personnel|footbag\ pass\ benefits\ for\ personnel|footbag\ pass\ benefits\ for\ all\ workers|footbag\ pass\ benefit\ for\ all\ colleagues|footbag\ pass\ benefits\ for\ all\ colleagues|footbag\ pass\ benefit\ for\ all\ teammates|footbag\ pass\ benefits\ for\ all\ teammates|footbag\ pass\ benefit\ for\ all\ personnel|footbag\ pass\ benefits\ for\ all\ personnel|footbag\ pass\ benefits\ for\ all\ members|footbag\ pass\ benefit\ for\ all\ members|footbag\ pass\ benefit\ program\ for\ employees|footbag\ pass\ benefits\ program\ for\ employees|footbag\ pass\ benefit\ plan\ for\ staff|footbag\ pass\ benefits\ plan\ for\ staff|footbag\ pass\ benefit\ program\ for\ staff|footbag\ pass\ benefit\ plan\ for\ employees|footbag\ pass\ benefits\ program\ for\ staff|footbag\ pass\ benefits\ plan\ for\ employees|footbag\ pass\ benefit\ for\ our\ staff|footbag\ pass\ benefits\ for\ our\ staff|footbag\ pass\ benefit\ for\ our\ team|footbag\ pass\ benefits\ for\ our\ team|footbag\ pass\ benefit\ for\ our\ employees|employee\ footbag\ pass\ benefit\ program|employee\ footbag\ pass\ benefit\ plan|employees\ footbag\ pass\ benefit\ program|staff\ footbag\ pass\ benefit\ program|monthly\ footbag\ pass\ benefit|monthly\ footbag\ pass\ benefits|monthly\ footbag\ pass\ benefit\ program|monthly\ footbag\ pass\ benefits\ program|monthly\ footbag\ pass\ benefit\ plan|monthly\ footbag\ pass\ benefits\ plan|free\ footbag\ pass\ benefit\ plan|free\ footbag\ pass\ benefits\ plan|footbag\ pass\ benefit\ plan\ provided|footbag\ pass\ benefits\ plan\ provided|footbag\ pass\ benefit\ package\ provided|our\ footbag\ pass\ benefits|footbag\-pass\ benefit\ for\ staff|footbag\-pass\ benefits\ for\ staff|footbag\-pass\ benefit\ for\ employees|footbag\-pass\ benefit\ for\ team|footbag\-pass\ benefit\ for\ all\ employees|footbag\-pass\ benefit\ for\ all\ staff|footbag\ pass\ benefit\ for\ contractors|footbag\ pass\ benefits\ for\ contractors|footbag\ pass\ benefit\ scheme|footbag\ pass\ benefits\ scheme|a\ footbag\-pass\-benefit|a\ footbag\-pass\ benefit|a\ footbag\ pass\-benefit|the\ footbag\-pass\-benefit|the\ footbag\-pass\ benefits|the\ footbag\ pass\-benefits|the\ footbag\-pass\-benefits|footbag\-pass\ benefits\ programs|footbag\-pass\-benefits\ programs|footbag\ pass\-benefits\ programs|annual\ footbag\ pass\ benefit|annual\ footbag\ pass\ benefits|annual\ footbag\ pass\ benefit\ program|annual\ footbag\ pass\ benefit\ plan|footbag\ pass\ benefit\ for\ interns|footbag\ pass\ benefits\ for\ interns|footbag\ pass\ benefit\ program\ for\ interns|generous\ footbag\ pass\ benefit|generous\ footbag\ pass\ benefits|footbag\ pass\ benefit\ for\ you|footbag\ pass\ benefits\ for\ you|with\ a\ footbag\ pass\ benefit|with\ a\ footbag\ pass\ benefits|footbag\ pass\ benefit\ program\ for\ team|footbag\ pass\ benefits\ program\ for\ team|footbag\ pass\ benefit\ plan\ for\ team|footbag\ pass\ benefits\ plan\ for\ team|footbag\ pass\ benefit\ program\ for\ the\ team|footbag\ pass\ benefit\ plan\ for\ the\ team|footbag\ pass\ benefit\ program\ for\ our\ team|footbag\ pass\ benefit\ plan\ for\ our\ team|footbag\ pass\ benefit\ package\ for\ team|footbag\ pass\ benefits\ package\ for\ team|footbag\ pass\ benefit\ programs\ for\ team|footbag\ pass\ benefit\ plans\ for\ team|footbag\ pass\ benefit\ for\ new\ hires|footbag\ pass\ benefits\ for\ new\ hires|footbag\ pass\ benefit\ program\ for\ new\ hires|quarterly\ footbag\ pass\ benefit|quarterly\ footbag\ pass\ benefits|quarterly\ footbag\ pass\ benefit\ program|quarterly\ footbag\ pass\ benefit\ plan|footbag\ passs\ benefit|footbag\ passs\ benefits|footbag\ pass\ benefit\ monthly|footbag\ pass\ benefits\ monthly|wellness\ footbag\ pass\ benefit|footbag\ pass\ benefit\.\.\.|footbag\ pass\ benefit\ program\ for\ all\ employees|footbag\ pass\ benefit\ plan\ for\ all\ staff|footbag\ pass\ benefit\ package\ for\ employees|footbag\ pass\ benefit\ program\ for\ contractors|footbag\ pass\ benefit\ scheme\ for\ employees|footbag\ pass\ benefit\ for\ all\ team\ members|footbag\ pass\ benefit\ available\ for\ employees|footbag\ pass\ benefit\ included\ for\ staff|footbag\ pass\ benefit\ stipend|footbag\ pass\ benefit\ of\ \$100|footbag\ pass\ benefits\ program\ for\ all\ employees|footbag\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ footbag\ pass\ benefit|free\ monthly\ footbag\ pass\ benefits|monthly\ free\ footbag\ pass\ benefit|free\ weekly\ footbag\ pass\ benefit|free\ annual\ footbag\ pass\ benefit|free\ quarterly\ footbag\ pass\ benefit|weekly\ footbag\ pass\ benefit|weekly\ footbag\ pass\ benefits|daily\ footbag\ pass\ benefit|daily\ footbag\ pass\ benefits|generous\ footbag\ pass\ benefit\ program|generous\ footbag\ pass\ benefits\ program|generous\ footbag\ pass\ benefit\ plan|generous\ footbag\ pass\ benefit\ package|monthly\ footbag\ pass\ benefit\ package|monthly\ footbag\ pass\ benefits\ package|annual\ footbag\ pass\ benefit\ package|quarterly\ footbag\ pass\ benefit\ package|weekly\ footbag\ pass\ benefit\ package|monthly\ footbag\ pass\ stipend\ benefit|footbag\ pass\ benefit\ entitlement|footbag\ pass\ benefits\ entitlement|footbag\ pass\ benefit\ offer|footbag\ pass\ benefits\ offer|footbag\ pass\ benefit\ perk|footbag\ pass\ benefits\ perk|footbag\ pass\ benefit\ available\ for\ staff|footbag\ pass\ benefit\ \(included\)|footbag\ pass\ benefits\ \(included\)|free\ footbag\ pass\ benefit\ for\ staff|free\ footbag\ pass\ benefits\ for\ staff|free\ footbag\ pass\ benefit\ for\ employees|free\ footbag\ pass\ benefits\ for\ employees|free\ footbag\ pass\ benefit\ for\ team|free\ footbag\ pass\ benefit\ for\ all\ staff|free\ footbag\ pass\ benefit\ for\ our\ staff|free\ footbag\ pass\ benefit\ for\ our\ team|our\ footbag\ pass\ benefit\ program|our\ footbag\ pass\ benefits\ program|our\ footbag\ pass\ benefit\ plan|our\ footbag\ pass\ benefits\ plan|our\ footbag\ pass\ benefit\ package|our\ footbag\ pass\ benefits\ package|your\ footbag\ pass\ benefit\ program|your\ footbag\ pass\ benefit\ plan|footbag\ pass\ benefit\ for\ remote\ staff|footbag\ pass\ benefits\ for\ remote\ staff|footbag\ pass\ benefit\ for\ remote\ employees|footbag\ pass\ benefits\ for\ remote\ employees|footbag\ pass\ benefit\ for\ remote\ team|footbag\ pass\ benefit\ for\ remote\ workers|footbag\ pass\ benefit\ for\ remote\ team\ members|remote\ footbag\ pass\ benefit|remote\ footbag\ pass\ benefits|remote\ footbag\ pass\ benefit\ program|footbag\ pass\ benefit\ for\ hybrid\ staff|footbag\ pass\ benefit\ for\ hybrid\ employees|hybrid\ footbag\ pass\ benefit|footbag\ pass\ benefit\ for\ on\-site\ staff|staff\ footbag\ pass\ benefit|staff\ footbag\ pass\ benefits|footbag\ pass\ benefit\ schemes|footbag\ pass\ benefits\ schemes|footbag\ pass\ benefit\ of\ \$50|footbag\ pass\ benefits\ of\ \$50|footbag\ pass\ benefit\ of\ \$25|footbag\ pass\ benefit\ of\ \$200|monthly\ free\ footbag\ pass\ benefits|free\ monthly\ footbag\ pass\ benefit\ program|with\ footbag\ pass\ benefits|with\ the\ footbag\ pass\ benefit|with\ the\ footbag\ pass\ benefits|our\ footbag\ pass\ benefit\ for\ staff|our\ footbag\ pass\ benefits\ for\ staff|our\ footbag\ pass\ benefit\ for\ employees|our\ footbag\ pass\ benefit\ for\ team|your\ footbag\ pass\ benefit\ for\ staff|footbag\ pass\ benefits\ provided|footbag\ pass\ benefit\ provided\ for\ staff|weekly\ footbag\ pass\ benefit\ program|weekly\ footbag\ pass\ benefits\ program|weekly\ footbag\ pass\ benefit\ plan|daily\ footbag\ pass\ benefit\ program|footbag\ pass\ benefit\ for\ part\-timers|footbag\ pass\ benefits\ for\ part\-timers|footbag\ pass\ benefit\ for\ part\-time\ staff|footbag\ pass\ benefit\ for\ full\-time\ staff|complimentary\ footbag\ pass\ benefit|complimentary\ footbag\ pass\ benefits|footbag\ pass\ benefit\ for\ vendors|footbag\ pass\ benefits\ for\ vendors|footbag\ pass\ benefit\ onsite|footbag\ pass\ benefits\ onsite|footbag\ pass\ benefit\ on\-site|footbag\ pass\ benefit\ for\ seasonal\ staff|footbag\ pass\ benefits\ for\ seasonal\ staff|footbag\ pass\ benefit\ for\ temporary\ staff|footbag\ pass\ benefits\ for\ temporary\ staff|footbag\ pass\ benefit\ for\ contract\ staff|footbag\ pass\ benefits\ for\ contract\ staff|footbag\ pass\ benefits\ for\ on\-site\ staff|footbag\ pass\ benefits\ for\ on\-site\ employees|footbag\ pass\ benefits\ for\ hybrid\ staff|footbag\ pass\ benefits\ for\ hybrid\ employees|footbag\ pass\ benefit\ for\ hybrid\ team|footbag\ pass\ benefits\ for\ hybrid\ team|footbag\ pass\ benefits\ for\ remote\ workers|footbag\ pass\ benefit\ for\ on\-site\ team|footbag\ pass\ benefits\ for\ on\-site\ team|footbag\ pass\ benefit\ for\ on\-site\ workers|footbag\ pass\ benefits\ for\ on\-site\ workers|footbag\ pass\ benefit\ included\ for\ everyone|footbag\ pass\ benefits\ included\ for\ everyone|footbag\ pass\ benefit\ \(free\)|footbag\ pass\ benefits\ \(free\)|footbag\ pass\ benefit\ for\ seasonal\ employees|footbag\ pass\ benefit\ for\ temporary\ employees|seasonal\ footbag\ pass\ benefit|temporary\ footbag\ pass\ benefit|footbag\ pass\ benefit\ for\ seasonal\ workers|footbag\ pass\ benefits\ for\ seasonal\ workers|footbag\ pass\ benefit\ for\ contract\ workers|footbag\ pass\ benefits\ for\ contract\ workers|footbag\ pass\ benefit\ for\ hybrid\ workers|footbag\ pass\ benefits\ for\ hybrid\ workers|footbag\ pass\ benefit\ options|footbag\ pass\ benefits\ options|footbag\ pass\ benefit\ option|footbag\ pass\ benefit\ for\ volunteers|footbag\ pass\ benefits\ for\ volunteers|footbag\ pass\ benefits\?|footbag\ pass\ benefits:|footbag\ pass\ benefits\.|footbag\ pass\ benefits!|footbag\ pass\ benefits\)|footbag\ pass\ benefit\ included\ for\ all|employees\ footbag\ pass\ benefit|employees\ footbag\ pass\ benefits|a\ footbag\ pass\ benefit\ for\ employees|a\ footbag\ pass\ benefit\ for\ staff|the\ footbag\ pass\ benefit\ for\ employees|the\ footbag\ pass\ benefit\ for\ staff|footbag\ pass\ benefit\ for\ the\ whole\ team|footbag\ pass\ benefits\ for\ the\ whole\ team|footbag\ pass\ benefit\ for\ everybody|footbag\ pass\ benefits\ for\ everybody|paid\ footbag\ pass\ benefit|paid\ footbag\ pass\ benefits|footbag\ pass\ benefit\ reimbursement|footbag\ pass\ benefits\ reimbursement|footbag\ pass\ benefit\ for\ new\ staff|footbag\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ footbag\ pass\ benefit|includes\ generous\ footbag\ pass\ benefit|footbag\ pass\ benefit\ for\ new\ employees|footbag\ pass\ benefits\ for\ new\ employees|footbag\ pass\ benefit\ for\ all|footbag\ pass\ benefits\ for\ all|footbag\ pass\ benefit\ for\ the\ staff|footbag\ pass\ benefits\ for\ the\ staff|footbag\ pass\ benefit\ for\ the\ employees|footbag\ pass\ benefits\ for\ the\ employees|footbag\ pass\ benefit\ for\ people|footbag\ pass\ benefits\ for\ people|footbag\ pass\ benefit\ for\ the\ office|footbag\ pass\ benefits\ for\ the\ office|offers\ footbag\ pass\ benefit|offers\ footbag\ pass\ benefits|footbag\ pass\ benefit\ at\ no\ cost|footbag\ pass\ benefits\ at\ no\ cost|footbag\ pass\ benefit\ annually|footbag\ pass\ benefits\ annually|footbag\ pass\ benefit\ yearly|footbag\ pass\ benefits\ yearly|footbag\ pass\ benefit\ for\ staff\ members|footbag\ pass\ benefits\ for\ staff\ members|footbag\ pass\ benefit\ of\ \$75|footbag\ pass\ benefit\ of\ \$150|footbag\ pass\ benefit\ of\ \$1000|yearly\ footbag\ pass\ benefit|yearly\ footbag\ pass\ benefits|we\ offer\ a\ footbag\ pass\ benefit|we\ offer\ footbag\ pass\ benefit|footbag\ pass\ benefit\ applies|footbag\ pass\ benefits\ apply|footbag\ pass\ benefit\ eligibility|footbag\ pass\ benefits\ eligibility|footbag\ pass\ benefit\ for\ freelancers|footbag\ pass\ benefits\ for\ freelancers|footbag\ pass\ benefit\ for\ gig\ workers|footbag\ pass\ benefit\ for\ shift\ workers|footbag\ pass\ benefit\ for\ night\ staff|footbag\ pass\ benefit\ for\ weekend\ staff|footbag\ pass\ benefit\ for\ hourly\ staff|footbag\ pass\ benefit\ for\ managers|footbag\ pass\ benefit\ for\ directors|footbag\ pass\ benefit\ for\ drivers|footbag\ pass\ benefit\ for\ nurses|footbag\ pass\ benefit\ for\ trainees|footbag\ pass\ benefit\ for\ part\-time\ workers|footbag\ pass\ benefits\ for\ part\-time\ workers|footbag\ pass\ benefit\ for\ full\-time\ workers|footbag\ pass\ benefits\ for\ full\-time\ workers|footbag\ pass\ benefit\ for\ our\ contractors|footbag\ pass\ benefits\ for\ our\ contractors|footbag\ pass\ benefit\ of\ \$250|footbag\ pass\ benefit\ of\ \$300|footbag\ pass\ benefit\ worth\ \$100|footbag\ pass\ benefit\ worth\ \$500|footbag\ pass\ benefit\ up\ to\ \$100|footbag\ pass\ benefits\ up\ to\ \$100|footbag\ pass\ benefit\ \(monthly\)|footbag\ pass\ benefits\ \(monthly\)|footbag\ pass\ benefit\ \(remote\)|footbag\ pass\ benefit\ \(for\ employees\)|footbag\ pass\ benefit\ subsidy|footbag\ pass\ benefit\ discount|footbag\ pass\ benefit\ voucher|subsidized\ footbag\ pass\ benefit|subsidized\ footbag\ pass\ benefits|company\ footbag\ pass\ benefit|company\ footbag\ pass\ benefits|footbag\ pass\ benefit\ –\ program|footbag\ pass\ benefit\ –\ included|footbag\ pass\ benefit!!|footbag\ pass\ benefits!!|footbag\ pass\ benefit!\?|footbag\ pass\ benefit\ for\ students|footbag\ pass\ benefits\ for\ students|footbag\ pass\ benefit\ for\ learners|footbag\ pass\ benefits\ for\ learners|footbag\ pass\ benefit\ for\ pupils|footbag\ pass\ benefit\ for\ teachers|footbag\ pass\ benefit\ for\ parents|footbag\ pass\ benefit\ for\ graduates|footbag\ pass\ benefit\ for\ alumni|footbag\ pass\ benefit\ for\ a\ student|student\ footbag\ pass\ benefit|student\ footbag\ pass\ benefits|footbag\ pass\ benefit\ credit|footbag\ pass\ benefits\ credit|footbag\ pass\ benefit\ credits|footbag\ pass\ benefit\ worth\ \$250|footbag\ pass\ benefits\ worth\ \$250|footbag\ pass\ benefit\ worth\ \$50|footbag\ pass\ benefit\ worth\ \$200|footbag\ pass\ benefit\ worth\ \$75|footbag\ pass\ benefit\ worth\ \$150|footbag\ pass\ benefit\ of\ \$500|footbag\ pass\ benefits\ of\ \$500|footbag\ pass\ benefit\ up\ to\ \$250|footbag\ pass\ benefits\ up\ to\ \$250|footbag\ pass\ benefit\ allowance|footbag\ pass\ benefits\ allowance|footbag\ pass\ benefit\ cashback|footbag\ pass\ benefit\ rebate|footbag\ pass\ benefit\ refund|footbag\ pass\ benefit\-programs|footbag\ pass\ benefits\-programs|footbag\ pass\ benefit\-plans|footbag\ pass\ benefit\-packages|footbag\ pass\ benefit–program|footbag\ pass\ benefit–programs|footbag\ pass\ benefit–plan|footbag\ pass\ benefit–plans|footbag\ pass\ benefit–package|footbag\ pass\ benefit–packages|footbag\ pass\ benefits–program|footbag\ pass\ benefits–programs|footbag\ pass\ benefit—program|footbag\ pass\ benefit—programs|footbag\ pass\ benefit—plan|footbag\ pass\ benefit—package|footbag\ pass\ benefit\ \(staff\)|footbag\ pass\ benefits\ \(staff\)|footbag\ pass\ benefit\ \(employees\)|footbag\ pass\ benefit\ \(team\)|footbag\ pass\ benefit\ \(all\ staff\)|footbag\ pass\ benefit\ \(everyone\)|footbag\ pass\ benefit\ \(for\ staff\)|no\ footbag\ pass\ benefit|no\ footbag\ pass\ benefits|footbag\ pass\ benefit\ policy|footbag\ pass\ benefits\ policy|footbag\ pass\ benefit\ policies|footbag\ pass\ benefits–plan|footbag\ pass\ benefits–plans|footbag\ pass\ benefits–package|footbag\ pass\ benefits–packages|footbag\ pass\ benefits—program|footbag\ pass\ benefits—programs|footbag\ pass\ benefits—plan|footbag\ pass\ benefits—plans|footbag\ pass\ benefits—package|footbag\ pass\ benefits—packages|footbag\ pass\ benefit—plans|footbag\ pass\ benefit—packages|footbag\ pass\ benefit\-perk|footbag\ pass\ benefit\-perks|footbag\ pass\ benefits\-perk|footbag\ pass\ benefit\-scheme|footbag\ pass\ benefit\-schemes|footbag\ pass\ benefit\-option|footbag\ pass\ benefit\-options|footbag\ pass\ benefit\-policy|footbag\ pass\ benefit\-policies|footbag\ pass\ benefit\-entitlement|footbag\ pass\ benefit\-reimbursement|footbag\ pass\ benefit\-stipend|footbag\ pass\ benefit\-allowance|a\ footbag\ pass\ benefit\ plan|a\ footbag\ pass\ benefit\ plans|a\ footbag\ pass\ benefit\ package|a\ footbag\ pass\ benefit\ packages|a\ footbag\ pass\ benefits\ plan|a\ footbag\ pass\ benefits\ package|a\ footbag\ pass\ benefit\ perk|a\ footbag\ pass\ benefit\ scheme|a\ footbag\ pass\ benefit\ policy|the\ footbag\ pass\ benefit\ plan|the\ footbag\ pass\ benefit\ package|the\ footbag\ pass\ benefits\ plan|the\ footbag\ pass\ benefits\ package|the\ footbag\ pass\ benefit\ perk|the\ footbag\ pass\ benefit\ scheme|footbag\ pass\ benefit\ today|footbag\ pass\ benefits\ today|footbag\ pass\ benefit\ now|footbag\ pass\ benefits\ now|footbag\ pass\ benefit\ plan\ today|footbag\ pass\ benefit\ program\ today|footbag\ pass\ benefit\ of\ \$400|footbag\ pass\ benefits\ of\ \$400|footbag\ pass\ benefit\ worth\ \$400|footbag\ pass\ benefits\ worth\ \$400|footbag\ pass\ benefit\ up\ to\ \$400|footbag\ pass\ benefits\ up\ to\ \$400|footbag\ pass\ benefit\ of\ \$600|footbag\ pass\ benefits\ of\ \$600|footbag\ pass\ benefit\ worth\ \$600|footbag\ pass\ benefits\ worth\ \$600|footbag\ pass\ benefit\ up\ to\ \$600|footbag\ pass\ benefits\ up\ to\ \$600|footbag\ pass\ benefit\ of\ \$800|footbag\ pass\ benefits\ of\ \$800|footbag\ pass\ benefit\ worth\ \$800|footbag\ pass\ benefits\ worth\ \$800|footbag\ pass\ benefit\ up\ to\ \$800|footbag\ pass\ benefits\ up\ to\ \$800|footbag\ pass\ benefit\ for\ dads|footbag\ pass\ benefits\ for\ dads|footbag\ pass\ benefit\ for\ fathers|footbag\ pass\ benefits\ for\ fathers|footbag\ pass\ benefits\ for\ parents|footbag\ pass\ benefit\ for\ crew|footbag\ pass\ benefits\ for\ crew|footbag\ pass\ benefit\ for\ aides|footbag\ pass\ benefits\ for\ aides|footbag\ pass\ benefit\ for\ temps|footbag\ pass\ benefits\ for\ temps|footbag\ pass\ benefit\ for\ helpers|footbag\ pass\ benefits\ for\ helpers|footbag\ pass\ benefit\ for\ apprentices|footbag\ pass\ benefits\ for\ apprentices|footbag\ pass\ benefit\ for\ applicants|footbag\ pass\ benefits\ for\ applicants|footbag\ pass\ benefit\ for\ candidates|footbag\ pass\ benefits\ for\ candidates|footbag\ pass\ benefit\ for\ executives|footbag\ pass\ benefits\ for\ executives|footbag\ pass\ benefit\ bonus|footbag\ pass\ benefits\ bonus|footbag\ pass\ benefit\ grant|footbag\ pass\ benefits\ grant|footbag\ pass\ benefit\ points|footbag\ pass\ benefits\ points|footbag\ pass\ benefit\ reward|footbag\ pass\ benefits\ reward|footbag\ pass\ benefit\ coverage|footbag\ pass\ benefits\ coverage|footbag\ pass\ benefit\ fund|footbag\ pass\ benefits\ fund|footbag\ pass\ benefit\ support|footbag\ pass\ benefits\ support|additional\ footbag\ pass\ benefit|additional\ footbag\ pass\ benefits|extra\ footbag\ pass\ benefit|extra\ footbag\ pass\ benefits|footbag\ pass\ benefit\ \$400|footbag\ pass\ benefits\ \$400|footbag\ pass\ benefit\ \$600|footbag\ pass\ benefits\ \$600|footbag\ pass\ benefit\ \$800|footbag\ pass\ benefits\ \$800|footbag\ pass\ benefit\ \$900|footbag\ pass\ benefits\ \$900|footbag\ pass\ benefit\ of\ \$900|footbag\ pass\ benefits\ of\ \$900|footbag\ pass\ benefit\ worth\ \$900|footbag\ pass\ benefits\ worth\ \$900|footbag\ pass\ benefit\ up\ to\ \$900|footbag\ pass\ benefits\ up\ to\ \$900|footbag\ pass\ benefit\ for\ moms|footbag\ pass\ benefits\ for\ moms|footbag\ pass\ benefit\ for\ mothers|footbag\ pass\ benefits\ for\ mothers|footbag\ pass\ benefit\ for\ kids|footbag\ pass\ benefits\ for\ kids|footbag\ pass\ benefit\ for\ children|footbag\ pass\ benefits\ for\ children|footbag\ pass\ benefit\ for\ seniors|footbag\ pass\ benefits\ for\ seniors|footbag\ pass\ benefit\ for\ retirees|footbag\ pass\ benefits\ for\ retirees|footbag\ pass\ benefit\ for\ veterans|footbag\ pass\ benefits\ for\ veterans|footbag\ pass\ benefit\ for\ spouses|footbag\ pass\ benefits\ for\ spouses|footbag\ pass\ benefit\ for\ partners|footbag\ pass\ benefits\ for\ partners|footbag\ pass\ benefit\ for\ families|footbag\ pass\ benefits\ for\ families|footbag\ pass\ benefit\ for\ dependents|footbag\ pass\ benefits\ for\ dependents|footbag\ pass\ benefit\ card|footbag\ pass\ benefits\ card|footbag\ pass\ benefit\ pass|footbag\ pass\ benefits\ pass|footbag\ pass\ benefit\ access|footbag\ pass\ benefits\ access|footbag\ pass\ benefit\ entry|footbag\ pass\ benefits\ entry|footbag\ pass\ benefit\ \$1000|footbag\ pass\ benefits\ \$1000|footbag\ pass\ benefit\ worth\ \$1000|footbag\ pass\ benefits\ worth\ \$1000|footbag\ pass\ benefit\ up\ to\ \$1000|footbag\ pass\ benefits\ up\ to\ \$1000|footbag\ pass\ benefit\ \$125|footbag\ pass\ benefits\ \$125|footbag\ pass\ benefit\ \$175|footbag\ pass\ benefits\ \$175|footbag\ pass\ benefit\ for\ grandparents|footbag\ pass\ benefits\ for\ grandparents|footbag\ pass\ benefit\ for\ toddlers|footbag\ pass\ benefits\ for\ toddlers|footbag\ pass\ benefit\ for\ infants|footbag\ pass\ benefits\ for\ infants|footbag\ pass\ benefit\ for\ babies|footbag\ pass\ benefits\ for\ babies|footbag\ pass\ benefit\ for\ teens|footbag\ pass\ benefits\ for\ teens|footbag\ pass\ benefit\ for\ teenagers|footbag\ pass\ benefits\ for\ teenagers|footbag\ pass\ benefit\ for\ adults|footbag\ pass\ benefits\ for\ adults|footbag\ pass\ benefit\ for\ women|footbag\ pass\ benefits\ for\ women|footbag\ pass\ benefit\ for\ men|footbag\ pass\ benefits\ for\ men|footbag\ pass\ benefit\ for\ girls|footbag\ pass\ benefits\ for\ girls|footbag\ pass\ benefit\ for\ boys|footbag\ pass\ benefits\ for\ boys|footbag\ pass\ benefit\ ticket|footbag\ pass\ benefits\ ticket|footbag\ pass\ benefits\ voucher|footbag\ pass\ benefit\ membership|footbag\ pass\ benefits\ membership|footbag\ pass\ benefit\ subscription|footbag\ pass\ benefits\ subscription|footbag\ pass\ benefit\ \$1500|footbag\ pass\ benefits\ \$1500|footbag\ pass\ benefit\ worth\ \$1500|footbag\ pass\ benefits\ worth\ \$1500|footbag\ pass\ benefit\ up\ to\ \$1500|footbag\ pass\ benefits\ up\ to\ \$1500|footbag\ pass\ benefit\ \$225|footbag\ pass\ benefits\ \$225|footbag\ pass\ benefit\ \$275|footbag\ pass\ benefits\ \$275|footbag\ pass\ benefit\ is\ included|footbag\ pass\ benefits\ are\ included|footbag\ pass\ benefit\ is\ provided|footbag\ pass\ benefits\ are\ provided|footbag\ pass\ benefit\ \-\ included|footbag\ pass\ benefits\ \-\ included|footbag\ pass\ benefit\ \-\ provided|footbag\ pass\ benefits\ \-\ provided|a\ monthly\ footbag\ pass\ benefit|a\ monthly\ footbag\ pass\ benefits|the\ monthly\ footbag\ pass\ benefit|footbag\ pass\ benefit\ per\ month|footbag\ pass\ benefits\ per\ month|footbag\ pass\ benefit\ per\ year|footbag\ pass\ benefits\ per\ year|footbag\ pass\ benefit\ \(worth\ \$100\)|footbag\ pass\ benefits\ \(worth\ \$100\)|footbag\ pass\ benefit\ \&\ more|footbag\ pass\ benefits\ \&\ more|footbag\ pass\ benefit\ from\ day\ one|footbag\ pass\ benefits\ from\ day\ one|footbag\ pass\ benefit\ for\ every\ employee|footbag\ pass\ benefits\ for\ every\ employee|footbag\ pass\ benefit\ for\ each\ employee|footbag\ pass\ benefits\ for\ each\ employee|footbag\ pass\ benefit\ for\ every\ worker|footbag\ pass\ benefits\ for\ every\ worker|footbag\ pass\ benefit\ for\ each\ worker|footbag\ pass\ benefits\ for\ each\ worker|footbag\ pass\ benefit\ for\ employee|footbag\ pass\ benefits\ for\ employee|footbag\ pass\ benefit\ for\ worker|footbag\ pass\ benefits\ for\ worker|footbag\ pass\ benefit\ for\ all\ the\ staff|footbag\ pass\ benefits\ for\ all\ the\ staff|footbag\ pass\ benefit\ for\ all\ the\ employees|footbag\ pass\ benefits\ for\ all\ the\ employees|footbag\ pass\ benefit\ perks|footbag\ pass\ benefits\ perks|footbag\ pass\ benefit\ weekly|footbag\ pass\ benefits\ weekly|footbag\ pass\ benefit\ \$700|footbag\ pass\ benefits\ \$700|footbag\ pass\ benefit\ \$500|footbag\ pass\ benefits\ \$500|footbag\ pass\ benefit\ worth\ \$950|footbag\ pass\ benefits\ worth\ \$950|footbag\ pass\ benefit\ worth\ \$700|footbag\ pass\ benefits\ worth\ \$700|footbag\ pass\ benefit\ up\ to\ \$700|footbag\ pass\ benefits\ up\ to\ \$700|footbag\ pass\ benefit\ for\ sons|footbag\ pass\ benefits\ for\ sons|footbag\ pass\ benefit\ for\ daughters|footbag\ pass\ benefits\ for\ daughters|footbag\ pass\ benefit\ for\ siblings|footbag\ pass\ benefits\ for\ siblings|footbag\ pass\ benefit\ for\ brothers|footbag\ pass\ benefits\ for\ brothers|footbag\ pass\ benefit\ for\ sisters|footbag\ pass\ benefits\ for\ sisters|footbag\ pass\ benefit\ for\ husbands|footbag\ pass\ benefits\ for\ husbands|footbag\ pass\ benefit\ for\ wives|footbag\ pass\ benefits\ for\ wives|footbag\ pass\ benefit\ for\ grandchildren|footbag\ pass\ benefits\ for\ grandchildren|footbag\ pass\ benefit\ for\ nieces|footbag\ pass\ benefits\ for\ nieces|footbag\ pass\ benefit\ for\ nephews|footbag\ pass\ benefits\ for\ nephews|footbag\ pass\ benefit\ for\ uncles|footbag\ pass\ benefits\ for\ uncles|footbag\ pass\ benefit\ for\ aunts|footbag\ pass\ benefits\ for\ aunts|footbag\ pass\ benefit\ for\ cousins|footbag\ pass\ benefits\ for\ cousins|footbag\ pass\ benefit\ wallet|footbag\ pass\ benefits\ wallet|footbag\ pass\ benefit\ gift|footbag\ pass\ benefits\ gift|footbag\ pass\ benefit\ coupon|footbag\ pass\ benefits\ coupon|footbag\ pass\ benefit\ deal|footbag\ pass\ benefits\ deal|footbag\ pass\ benefit\ credit\ card|footbag\ pass\ benefits\ credit\ card|footbag\ pass\ benefit\ gift\ card|footbag\ pass\ benefits\ gift\ card|footbag\ pass\ benefit\ \$2000|footbag\ pass\ benefits\ \$2000|footbag\ pass\ benefit\ worth\ \$2000|footbag\ pass\ benefits\ worth\ \$2000|footbag\ pass\ benefit\ up\ to\ \$2000|footbag\ pass\ benefits\ up\ to\ \$2000|footbag\ pass\ benefit\ \$325|footbag\ pass\ benefits\ \$325|footbag\ pass\ benefit\ \$375|footbag\ pass\ benefits\ \$375|footbag\ pass\ benefit…|footbag\ pass\ benefits…|footbag\ pass\ benefit\ …|footbag\ pass\ benefits\ …|footbag\ pass\ benefit\-|footbag\ pass\ benefits\-|footbag\ pass\ benefit\ \-|footbag\ pass\ benefits\ \-|footbag\ pass\ benefit–|footbag\ pass\ benefits–|footbag\ pass\ benefit—|footbag\ pass\ benefits—|footbag\ pass\ benefit\ wallet\ for\ employees|footbag\ pass\ benefits\ wallet\ for\ employees|footbag\ pass\ benefit\ wallet\ for\ staff|footbag\ pass\ benefits\ wallet\ for\ staff|footbag\ pass\ benefit\ for\ in\-laws|footbag\ pass\ benefits\ for\ in\-laws|footbag\ pass\ benefit\ for\ stepchildren|footbag\ pass\ benefits\ for\ stepchildren|footbag\ pass\ benefit\ for\ stepkids|footbag\ pass\ benefits\ for\ stepkids|footbag\ pass\ benefit\ for\ foster\ children|footbag\ pass\ benefits\ for\ foster\ children|footbag\ pass\ benefit\ for\ adopted\ children|footbag\ pass\ benefits\ for\ adopted\ children|footbag\ pass\ benefit\ for\ godchildren|footbag\ pass\ benefits\ for\ godchildren|footbag\ pass\ benefit\ for\ grandsons|footbag\ pass\ benefits\ for\ grandsons|footbag\ pass\ benefit\ for\ granddaughters|footbag\ pass\ benefits\ for\ granddaughters|footbag\ pass\ benefit\ for\ great\-grandchildren|footbag\ pass\ benefits\ for\ great\-grandchildren|footbag\ pass\ benefit\ for\ parents\-in\-law|footbag\ pass\ benefits\ for\ parents\-in\-law|footbag\ pass\ benefit\ for\ mothers\-in\-law|footbag\ pass\ benefits\ for\ mothers\-in\-law|footbag\ pass\ benefit\ for\ fathers\-in\-law|footbag\ pass\ benefits\ for\ fathers\-in\-law|footbag\ pass\ benefit\ for\ sisters\-in\-law|footbag\ pass\ benefits\ for\ sisters\-in\-law|footbag\ pass\ benefit\ for\ brothers\-in\-law|footbag\ pass\ benefits\ for\ brothers\-in\-law|footbag\ pass\ benefit\ check|footbag\ pass\ benefits\ check|footbag\ pass\ benefit\ payout|footbag\ pass\ benefits\ payout|footbag\ pass\ benefit\ app|footbag\ pass\ benefits\ app|footbag\ pass\ benefit\ portal|footbag\ pass\ benefits\ portal|footbag\ pass\ benefit\ account|footbag\ pass\ benefits\ account|footbag\ pass\ benefit\ balance|footbag\ pass\ benefits\ balance|footbag\ pass\ benefit\ \$2500|footbag\ pass\ benefits\ \$2500|footbag\ pass\ benefit\ worth\ \$2500|footbag\ pass\ benefits\ worth\ \$2500|footbag\ pass\ benefit\ up\ to\ \$2500|footbag\ pass\ benefits\ up\ to\ \$2500|footbag\ pass\ benefit\ \$100|footbag\ pass\ benefits\ \$100|footbag\ pass\ benefit\ \$425|footbag\ pass\ benefits\ \$425|footbag\ pass\ benefit\ \$475|footbag\ pass\ benefits\ \$475|footbag\ pass\ benefit\ each\ month|footbag\ pass\ benefits\ each\ month|footbag\ pass\ benefit\ every\ month|footbag\ pass\ benefits\ every\ month|footbag\ pass\ benefit\ each\ year|footbag\ pass\ benefits\ each\ year|footbag\ pass\ benefit\ every\ year|footbag\ pass\ benefits\ every\ year|footbag\ pass\ benefit\ each\ week|footbag\ pass\ benefits\ each\ week|footbag\ pass\ benefit\ every\ week|footbag\ pass\ benefits\ every\ week|footbag\ pass\ benefit\ each\ day|footbag\ pass\ benefits\ each\ day|footbag\ pass\ benefit\ every\ day|footbag\ pass\ benefits\ every\ day|footbag\ pass\ benefit\ per\ week|footbag\ pass\ benefits\ per\ week|footbag\ pass\ benefit\ per\ day|footbag\ pass\ benefits\ per\ day|footbag\ pass\ benefit;|footbag\ pass\ benefits;|footbag\ pass\ benefit,|footbag\ pass\ benefits,|footbag\ pass\ benefit\ check\ for\ employees|footbag\ pass\ benefits\ check\ for\ employees|footbag\ pass\ benefit\ account\ for\ staff|footbag\ pass\ benefits\ account\ for\ staff|free\ footbag\ pass\ benefits\ for\ all\ staff|free\ footbag\ pass\ benefit\ for\ all\ employees|free\ footbag\ pass\ benefits\ for\ all\ employees|free\ footbag\ pass\ benefits\ for\ team|free\ footbag\ pass\ benefit\ for\ volunteers|free\ footbag\ pass\ benefits\ for\ volunteers|free\ footbag\ pass\ benefit\ for\ workers|free\ footbag\ pass\ benefits\ for\ workers|free\ footbag\ pass\ benefit\ for\ everyone|free\ footbag\ pass\ benefits\ for\ everyone|free\ footbag\ pass\ benefit\ for\ team\ members|free\ footbag\ pass\ benefits\ for\ team\ members|free\ footbag\ pass\ benefit\ for\ colleagues|free\ footbag\ pass\ benefits\ for\ colleagues|includes\ footbag\ pass\ benefit\ for\ staff|includes\ footbag\ pass\ benefits\ for\ staff|includes\ footbag\ pass\ benefit\ for\ employees|includes\ footbag\ pass\ benefits\ for\ employees|includes\ footbag\ pass\ benefit\ for\ all\ staff|includes\ footbag\ pass\ benefits\ for\ all\ staff|includes\ footbag\ pass\ benefit\ for\ all\ employees|includes\ footbag\ pass\ benefits\ for\ all\ employees|includes\ footbag\ pass\ benefit\ for\ team|includes\ footbag\ pass\ benefits\ for\ team|includes\ footbag\ pass\ benefit\ for\ volunteers|includes\ footbag\ pass\ benefits\ for\ volunteers|includes\ footbag\ pass\ benefit\ for\ workers|includes\ footbag\ pass\ benefits\ for\ workers|includes\ footbag\ pass\ benefit\ for\ everyone|includes\ footbag\ pass\ benefits\ for\ everyone|includes\ footbag\ pass\ benefit\ for\ team\ members|includes\ footbag\ pass\ benefits\ for\ team\ members|includes\ footbag\ pass\ benefit\ for\ colleagues|includes\ footbag\ pass\ benefits\ for\ colleagues|with\ footbag\ pass\ benefit\ for\ staff|with\ footbag\ pass\ benefits\ for\ staff|with\ footbag\ pass\ benefit\ for\ employees|with\ footbag\ pass\ benefits\ for\ employees|with\ footbag\ pass\ benefit\ for\ all\ staff|with\ footbag\ pass\ benefits\ for\ all\ staff|with\ footbag\ pass\ benefit\ for\ all\ employees|with\ footbag\ pass\ benefits\ for\ all\ employees|with\ footbag\ pass\ benefit\ for\ team|with\ footbag\ pass\ benefits\ for\ team|with\ footbag\ pass\ benefit\ for\ volunteers|with\ footbag\ pass\ benefits\ for\ volunteers|with\ footbag\ pass\ benefit\ for\ workers|with\ footbag\ pass\ benefits\ for\ workers|with\ footbag\ pass\ benefit\ for\ everyone|with\ footbag\ pass\ benefits\ for\ everyone|with\ footbag\ pass\ benefit\ for\ team\ members|with\ footbag\ pass\ benefits\ for\ team\ members|with\ footbag\ pass\ benefit\ for\ colleagues|with\ footbag\ pass\ benefits\ for\ colleagues|our\ footbag\ pass\ benefits\ for\ employees|our\ footbag\ pass\ benefit\ for\ all\ staff|our\ footbag\ pass\ benefits\ for\ all\ staff|our\ footbag\ pass\ benefit\ for\ all\ employees|our\ footbag\ pass\ benefits\ for\ all\ employees|our\ footbag\ pass\ benefits\ for\ team|our\ footbag\ pass\ benefit\ for\ volunteers|our\ footbag\ pass\ benefits\ for\ volunteers|our\ footbag\ pass\ benefit\ for\ workers|our\ footbag\ pass\ benefits\ for\ workers|our\ footbag\ pass\ benefit\ for\ everyone|our\ footbag\ pass\ benefits\ for\ everyone|our\ footbag\ pass\ benefit\ for\ team\ members|our\ footbag\ pass\ benefits\ for\ team\ members|our\ footbag\ pass\ benefit\ for\ colleagues|our\ footbag\ pass\ benefits\ for\ colleagues|your\ footbag\ pass\ benefits\ for\ staff|your\ footbag\ pass\ benefit\ for\ employees|your\ footbag\ pass\ benefits\ for\ employees|your\ footbag\ pass\ benefit\ for\ all\ staff|your\ footbag\ pass\ benefits\ for\ all\ staff|your\ footbag\ pass\ benefit\ for\ all\ employees|your\ footbag\ pass\ benefits\ for\ all\ employees|your\ footbag\ pass\ benefit\ for\ team|your\ footbag\ pass\ benefits\ for\ team|your\ footbag\ pass\ benefit\ for\ volunteers|your\ footbag\ pass\ benefits\ for\ volunteers|your\ footbag\ pass\ benefit\ for\ workers|your\ footbag\ pass\ benefits\ for\ workers|your\ footbag\ pass\ benefit\ for\ everyone|your\ footbag\ pass\ benefits\ for\ everyone|your\ footbag\ pass\ benefit\ for\ team\ members|your\ footbag\ pass\ benefits\ for\ team\ members|your\ footbag\ pass\ benefit\ for\ colleagues|your\ footbag\ pass\ benefits\ for\ colleagues|footbag\ pass\ benefit\ for\ widows|footbag\ pass\ benefits\ for\ widows|footbag\ pass\ benefit\ for\ widowers|footbag\ pass\ benefits\ for\ widowers|footbag\ pass\ benefit\ for\ orphans|footbag\ pass\ benefits\ for\ orphans|footbag\ pass\ benefit\ for\ foster\ parents|footbag\ pass\ benefits\ for\ foster\ parents|footbag\ pass\ benefit\ for\ single\ parents|footbag\ pass\ benefits\ for\ single\ parents|footbag\ pass\ benefit\ for\ new\ parents|footbag\ pass\ benefits\ for\ new\ parents|footbag\ pass\ benefit\ for\ expecting\ mothers|footbag\ pass\ benefits\ for\ expecting\ mothers|footbag\ pass\ benefit\ for\ pregnant\ women|footbag\ pass\ benefits\ for\ pregnant\ women|footbag\ pass\ benefit\ helpline|footbag\ pass\ benefits\ helpline|footbag\ pass\ benefit\ hotline|footbag\ pass\ benefits\ hotline|footbag\ pass\ benefit\ center|footbag\ pass\ benefits\ center|footbag\ pass\ benefit\ centre|footbag\ pass\ benefits\ centre|footbag\ pass\ benefit\ office|footbag\ pass\ benefits\ office|footbag\ pass\ benefit\ desk|footbag\ pass\ benefits\ desk|footbag\ pass\ benefit\ line|footbag\ pass\ benefits\ line|footbag\ pass\ benefit\ \$3000|footbag\ pass\ benefits\ \$3000|footbag\ pass\ benefit\ worth\ \$3000|footbag\ pass\ benefits\ worth\ \$3000|footbag\ pass\ benefit\ up\ to\ \$3000|footbag\ pass\ benefits\ up\ to\ \$3000|footbag\ pass\ benefit\ \$525|footbag\ pass\ benefits\ \$525|footbag\ pass\ benefit\ \$575|footbag\ pass\ benefits\ \$575|footbag\ pass\ benefit\ twice\ a\ month|footbag\ pass\ benefits\ twice\ a\ month|footbag\ pass\ benefit\ twice\ a\ year|footbag\ pass\ benefits\ twice\ a\ year|footbag\ pass\ benefit\ once\ a\ month|footbag\ pass\ benefits\ once\ a\ month|footbag\ pass\ benefit\ once\ a\ year|footbag\ pass\ benefits\ once\ a\ year|footbag\ pass\ benefit\.\.|footbag\ pass\ benefits\.\.|free\ footbag\-pass\ benefit|free\ footbag\-pass\ benefits|includes\ footbag\-pass\ benefit|includes\ footbag\-pass\ benefits|with\ footbag\-pass\ benefit|with\ footbag\-pass\ benefits|our\ footbag\-pass\ benefit|our\ footbag\-pass\ benefits|your\ footbag\-pass\ benefit|your\ footbag\-pass\ benefits|a\ footbag\-pass\ benefits|the\ footbag\-pass\ benefit|monthly\ footbag\-pass\ benefit|monthly\ footbag\-pass\ benefits|annual\ footbag\-pass\ benefit|annual\ footbag\-pass\ benefits|generous\ footbag\-pass\ benefit|generous\ footbag\-pass\ benefits|paid\ footbag\-pass\ benefit|paid\ footbag\-pass\ benefits|footbag\-pass\ benefits\ for\ employees|footbag\-pass\ benefits\ for\ all\ staff|footbag\-pass\ benefits\ for\ all\ employees|footbag\-pass\ benefits\ for\ team|footbag\-pass\ benefit\ for\ volunteers|footbag\-pass\ benefits\ for\ volunteers|footbag\-pass\ benefit\ for\ workers|footbag\-pass\ benefits\ for\ workers|footbag\-pass\ benefit\ for\ everyone|footbag\-pass\ benefits\ for\ everyone|footbag\-pass\ benefit\ for\ team\ members|footbag\-pass\ benefits\ for\ team\ members|footbag\-pass\ benefit\ for\ colleagues|footbag\-pass\ benefits\ for\ colleagues|footbag\-pass\ benefit\ for\ contractors|footbag\-pass\ benefits\ for\ contractors|footbag\-pass\ benefit\ for\ interns|footbag\-pass\ benefits\ for\ interns|footbag\-pass\ benefit\ package|footbag\-pass\ benefits\ package|footbag\-pass\ benefit\ scheme|footbag\-pass\ benefits\ scheme|footbag\-pass\ benefit\ policy|footbag\-pass\ benefits\ policy|footbag\-pass\ benefit\ perk|footbag\-pass\ benefits\ perk|footbag\-pass\ benefit\ options|footbag\-pass\ benefits\ options|footbag\ pass\ benefit\ \$3500|footbag\ pass\ benefits\ \$3500|footbag\ pass\ benefit\ worth\ \$3500|footbag\ pass\ benefits\ worth\ \$3500|footbag\ pass\ benefit\ up\ to\ \$3500|footbag\ pass\ benefits\ up\ to\ \$3500|footbag\ pass\ benefit\ \$625|footbag\ pass\ benefits\ \$625|footbag\ pass\ benefit\ \$675|footbag\ pass\ benefits\ \$675|footbag\ pass\ benefit\ for\ stepparents|footbag\ pass\ benefits\ for\ stepparents|footbag\ pass\ benefit\ for\ stepmothers|footbag\ pass\ benefits\ for\ stepmothers|footbag\ pass\ benefit\ for\ stepfathers|footbag\ pass\ benefits\ for\ stepfathers|footbag\ pass\ benefit\ for\ godparents|footbag\ pass\ benefits\ for\ godparents|footbag\ pass\ benefit\ for\ godmothers|footbag\ pass\ benefits\ for\ godmothers|footbag\ pass\ benefit\ for\ godfathers|footbag\ pass\ benefits\ for\ godfathers|footbag\ pass\ benefit\ for\ boyfriends|footbag\ pass\ benefits\ for\ boyfriends|footbag\ pass\ benefit\ for\ girlfriends|footbag\ pass\ benefits\ for\ girlfriends|footbag\ pass\ benefit\ marketplace|footbag\ pass\ benefits\ marketplace|footbag\ pass\ benefit\ store|footbag\ pass\ benefits\ store|footbag\ pass\ benefit\ shop|footbag\ pass\ benefits\ shop|footbag\ pass\ benefit\ catalog|footbag\ pass\ benefits\ catalog|footbag\ pass\ benefit\ catalogue|footbag\ pass\ benefits\ catalogue|footbag\ pass\ benefit\ directory|footbag\ pass\ benefits\ directory|footbag\ pass\ benefit\ guide|footbag\ pass\ benefits\ guide|footbag\ pass\ benefit\ handbook|footbag\ pass\ benefits\ handbook|footbag\ pass\ benefit\ every\ other\ month|footbag\ pass\ benefits\ every\ other\ month|footbag\ pass\ benefit\ every\ other\ year|footbag\ pass\ benefits\ every\ other\ year|footbag\ pass\ benefit\ every\ other\ week|footbag\ pass\ benefits\ every\ other\ week|footbag\ pass\ benefit\ twice\ weekly|footbag\ pass\ benefits\ twice\ weekly|footbag\ pass\ benefit\ twice\ monthly|footbag\ pass\ benefits\ twice\ monthly|footbag\ pass\ benefit\ twice\ yearly|footbag\ pass\ benefits\ twice\ yearly|footbag\ pass\ benefit\ once\ weekly|footbag\ pass\ benefits\ once\ weekly|footbag\ pass\ benefits\.\.\.|"footbag\ pass\ benefit"|"footbag\ pass\ benefits"|'footbag\ pass\ benefit'|'footbag\ pass\ benefits'|“footbag\ pass\ benefit”|“footbag\ pass\ benefits”|‘footbag\ pass\ benefit’|‘footbag\ pass\ benefits’|\[footbag\ pass\ benefit\]|\[footbag\ pass\ benefits\]|\{footbag\ pass\ benefit\}|\{footbag\ pass\ benefits\}|«footbag\ pass\ benefit»|«footbag\ pass\ benefits»|\(footbag\ pass\ benefit|\(footbag\ pass\ benefits|\[footbag\ pass\ benefit|\[footbag\ pass\ benefits|footbag​\ pass\ benefit|footbag​\ pass\ benefits|footbag\ pass\ bene​fit|footbag\ pass\ bene​fits|footbag‌\ pass\ benefit|footbag‌\ pass\ benefits|footbag\ pass\ bene‌fit|footbag\ pass\ bene‌fits|footbag‍\ pass\ benefit|footbag‍\ pass\ benefits|footbag\ pass\ bene‍fit|footbag\ pass\ bene‍fits|footbag­\ pass\ benefit|footbag­\ pass\ benefits|footbag\ pass\ bene­fit|footbag\ pass\ bene­fits|footbag⁠\ pass\ benefit|footbag⁠\ pass\ benefits|footbag\ pass\ bene⁠fit|footbag\ pass\ bene⁠fits|footbag﻿\ pass\ benefit|footbag﻿\ pass\ benefits|footbag\ pass\ bene﻿fit|footbag\ pass\ bene﻿fits|footbag\ pass\ benefit\ \&\ perks|footbag\ pass\ benefits\ \&\ perks|footbag\ pass\ benefit\ \+\ perks|footbag\ pass\ benefits\ \+\ perks|footbag\ pass\ benefit\ \&\ benefits|footbag\ pass\ benefits\ \&\ benefits|footbag\ pass\ benefit\ \+\ benefits|footbag\ pass\ benefits\ \+\ benefits|footbag\ pass\ benefit\ \&\ extras|footbag\ pass\ benefits\ \&\ extras|footbag\ pass\ benefit\ \+\ extras|footbag\ pass\ benefits\ \+\ extras|plus\ footbag\ pass\ benefit|plus\ footbag\ pass\ benefits|plus\ footbag\ pass\ benefit\ program|plus\ footbag\ pass\ benefits\ program|also\ footbag\ pass\ benefit|also\ footbag\ pass\ benefits|also\ footbag\ pass\ benefit\ program|also\ footbag\ pass\ benefits\ program|our\ footbag\ pass\ benefit\ scheme|our\ footbag\ pass\ benefits\ scheme|our\ footbag\ pass\ benefit\ perk|our\ footbag\ pass\ benefits\ perk|your\ footbag\ pass\ benefits\ program|your\ footbag\ pass\ benefits\ plan|your\ footbag\ pass\ benefit\ package|your\ footbag\ pass\ benefits\ package|your\ footbag\ pass\ benefit\ scheme|your\ footbag\ pass\ benefits\ scheme|your\ footbag\ pass\ benefit\ perk|your\ footbag\ pass\ benefits\ perk|the\ footbag\ pass\ benefits\ program|the\ footbag\ pass\ benefits\ scheme|the\ footbag\ pass\ benefits\ perk|a\ footbag\ pass\ benefits\ scheme|a\ footbag\ pass\ benefits\ perk|free\ footbag\ pass\ benefit\ package|free\ footbag\ pass\ benefits\ package|free\ footbag\ pass\ benefit\ scheme|free\ footbag\ pass\ benefits\ scheme|free\ footbag\ pass\ benefit\ perk|free\ footbag\ pass\ benefits\ perk|staff\ footbag\ pass\ benefits\ program|staff\ footbag\ pass\ benefit\ plan|staff\ footbag\ pass\ benefits\ plan|staff\ footbag\ pass\ benefit\ package|staff\ footbag\ pass\ benefits\ package|staff\ footbag\ pass\ benefit\ scheme|staff\ footbag\ pass\ benefits\ scheme|staff\ footbag\ pass\ benefit\ perk|staff\ footbag\ pass\ benefits\ perk|employee\ footbag\ pass\ benefits\ plan|employee\ footbag\ pass\ benefit\ package|employee\ footbag\ pass\ benefits\ package|employee\ footbag\ pass\ benefit\ scheme|employee\ footbag\ pass\ benefits\ scheme|employee\ footbag\ pass\ benefit\ perk|employee\ footbag\ pass\ benefits\ perk|monthly\ footbag\ pass\ benefit\ scheme|monthly\ footbag\ pass\ benefits\ scheme|monthly\ footbag\ pass\ benefit\ perk|monthly\ footbag\ pass\ benefits\ perk|annual\ footbag\ pass\ benefits\ program|annual\ footbag\ pass\ benefits\ plan|annual\ footbag\ pass\ benefits\ package|annual\ footbag\ pass\ benefit\ scheme|annual\ footbag\ pass\ benefits\ scheme|annual\ footbag\ pass\ benefit\ perk|annual\ footbag\ pass\ benefits\ perk|generous\ footbag\ pass\ benefits\ plan|generous\ footbag\ pass\ benefits\ package|generous\ footbag\ pass\ benefit\ scheme|generous\ footbag\ pass\ benefits\ scheme|generous\ footbag\ pass\ benefit\ perk|generous\ footbag\ pass\ benefits\ perk|paid\ footbag\ pass\ benefit\ program|paid\ footbag\ pass\ benefits\ program|paid\ footbag\ pass\ benefit\ plan|paid\ footbag\ pass\ benefits\ plan|paid\ footbag\ pass\ benefit\ package|paid\ footbag\ pass\ benefits\ package|paid\ footbag\ pass\ benefit\ scheme|paid\ footbag\ pass\ benefits\ scheme|paid\ footbag\ pass\ benefit\ perk|paid\ footbag\ pass\ benefits\ perk|includes\ footbag\ pass\ benefits\ program|includes\ footbag\ pass\ benefit\ plan|includes\ footbag\ pass\ benefits\ plan|includes\ footbag\ pass\ benefit\ package|includes\ footbag\ pass\ benefits\ package|includes\ footbag\ pass\ benefit\ scheme|includes\ footbag\ pass\ benefits\ scheme|includes\ footbag\ pass\ benefit\ perk|includes\ footbag\ pass\ benefits\ perk|with\ footbag\ pass\ benefit\ program|with\ footbag\ pass\ benefits\ program|with\ footbag\ pass\ benefit\ plan|with\ footbag\ pass\ benefits\ plan|with\ footbag\ pass\ benefit\ package|with\ footbag\ pass\ benefits\ package|with\ footbag\ pass\ benefit\ scheme|with\ footbag\ pass\ benefits\ scheme|with\ footbag\ pass\ benefit\ perk|with\ footbag\ pass\ benefits\ perk|footbag\ pass\ benefit\ for\ fiances|footbag\ pass\ benefits\ for\ fiances|footbag\ pass\ benefit\ for\ fiancees|footbag\ pass\ benefits\ for\ fiancees|footbag\ pass\ benefit\ for\ roommates|footbag\ pass\ benefits\ for\ roommates|footbag\ pass\ benefit\ for\ housemates|footbag\ pass\ benefits\ for\ housemates|footbag\ pass\ benefit\ for\ neighbors|footbag\ pass\ benefits\ for\ neighbors|footbag\ pass\ benefit\ for\ neighbours|footbag\ pass\ benefits\ for\ neighbours|footbag\ pass\ benefit\ for\ guests|footbag\ pass\ benefits\ for\ guests|footbag\ pass\ benefit\ for\ visitors|footbag\ pass\ benefits\ for\ visitors|footbag\ pass\ benefit\ lounge|footbag\ pass\ benefits\ lounge|footbag\ pass\ benefit\ room|footbag\ pass\ benefits\ room|footbag\ pass\ benefit\ space|footbag\ pass\ benefits\ space|footbag\ pass\ benefit\ area|footbag\ pass\ benefits\ area|footbag\ pass\ benefit\ zone|footbag\ pass\ benefits\ zone|footbag\ pass\ benefit\ corner|footbag\ pass\ benefits\ corner|footbag\ pass\ benefit\ hub|footbag\ pass\ benefits\ hub|footbag\ pass\ benefit\ club|footbag\ pass\ benefits\ club|footbag\ pass\ benefit\ \$4000|footbag\ pass\ benefits\ \$4000|footbag\ pass\ benefit\ worth\ \$4000|footbag\ pass\ benefits\ worth\ \$4000|footbag\ pass\ benefit\ up\ to\ \$4000|footbag\ pass\ benefits\ up\ to\ \$4000|footbag\ pass\ benefit\ \$725|footbag\ pass\ benefits\ \$725|footbag\ pass\ benefit\ \$775|footbag\ pass\ benefits\ \$775|footbag\ pass\ benefit\ every\ fortnight|footbag\ pass\ benefits\ every\ fortnight|footbag\ pass\ benefit\ fortnightly|footbag\ pass\ benefits\ fortnightly|footbag\ pass\ benefit\ biweekly|footbag\ pass\ benefits\ biweekly|footbag\ pass\ benefit\ every\ two\ weeks|footbag\ pass\ benefits\ every\ two\ weeks|footbag\ pass\ benefit\ every\ two\ months|footbag\ pass\ benefits\ every\ two\ months|footbag\ pass\ benefit\~|footbag\ pass\ benefits\~|footbag\ pass\ benefit\*|footbag\ pass\ benefits\*|footbag\ pass\ benefit\ for\ landlords|footbag\ pass\ benefits\ for\ landlords|footbag\ pass\ benefit\ for\ landladies|footbag\ pass\ benefits\ for\ landladies|footbag\ pass\ benefit\ for\ tenants|footbag\ pass\ benefits\ for\ tenants|footbag\ pass\ benefit\ for\ renters|footbag\ pass\ benefits\ for\ renters|footbag\ pass\ benefit\ for\ homeowners|footbag\ pass\ benefits\ for\ homeowners|footbag\ pass\ benefit\ for\ residents|footbag\ pass\ benefits\ for\ residents|footbag\ pass\ benefit\ for\ occupants|footbag\ pass\ benefits\ for\ occupants|footbag\ pass\ benefit\ for\ dwellers|footbag\ pass\ benefits\ for\ dwellers|footbag\ pass\ benefit\ for\ lodgers|footbag\ pass\ benefits\ for\ lodgers|footbag\ pass\ benefit\ for\ boarders|footbag\ pass\ benefits\ for\ boarders|footbag\ pass\ benefit\ arena|footbag\ pass\ benefits\ arena|footbag\ pass\ benefit\ stadium|footbag\ pass\ benefits\ stadium|footbag\ pass\ benefit\ venue|footbag\ pass\ benefits\ venue|footbag\ pass\ benefit\ campus|footbag\ pass\ benefits\ campus|footbag\ pass\ benefit\ facility|footbag\ pass\ benefits\ facility|footbag\ pass\ benefit\ complex|footbag\ pass\ benefits\ complex|footbag\ pass\ benefit\ pavilion|footbag\ pass\ benefits\ pavilion|footbag\ pass\ benefit\ terrace|footbag\ pass\ benefits\ terrace|footbag\ pass\ benefit\ balcony|footbag\ pass\ benefits\ balcony|footbag\ pass\ benefit\ deck|footbag\ pass\ benefits\ deck|footbag\ pass\ benefit\ patio|footbag\ pass\ benefits\ patio|footbag\ pass\ benefit\ \$4500|footbag\ pass\ benefits\ \$4500|footbag\ pass\ benefit\ worth\ \$4500|footbag\ pass\ benefits\ worth\ \$4500|footbag\ pass\ benefit\ up\ to\ \$4500|footbag\ pass\ benefits\ up\ to\ \$4500|footbag\ pass\ benefit\ \$825|footbag\ pass\ benefits\ \$825|footbag\ pass\ benefit\ \$875|footbag\ pass\ benefits\ \$875|footbag\ pass\ benefit\ each\ quarter|footbag\ pass\ benefits\ each\ quarter|footbag\ pass\ benefit\ per\ quarter|footbag\ pass\ benefits\ per\ quarter|footbag\ pass\ benefit\ every\ semester|footbag\ pass\ benefits\ every\ semester|footbag\ pass\ benefit\ each\ semester|footbag\ pass\ benefits\ each\ semester|footbag\ pass\ benefit\ per\ semester|footbag\ pass\ benefits\ per\ semester|footbag\ pass\ benefit\ every\ trimester|footbag\ pass\ benefits\ every\ trimester|footbag\ pass\ benefit\^|footbag\ pass\ benefits\^|footbag\ pass\ benefit\#|footbag\ pass\ benefits\#|footbag\ pass\ benefit@|footbag\ pass\ benefits@|•footbag\ pass\ benefit|•footbag\ pass\ benefits|\*\ footbag\ pass\ benefit|\*\ footbag\ pass\ benefits|>\ footbag\ pass\ benefit|>\ footbag\ pass\ benefits|—\ footbag\ pass\ benefit|—\ footbag\ pass\ benefits|–\ footbag\ pass\ benefit|–\ footbag\ pass\ benefits|enjoy\ footbag\ pass\ benefit|enjoy\ footbag\ pass\ benefits|enjoy\ footbag\ pass\ benefit\ program|enjoy\ footbag\ pass\ benefits\ program|get\ footbag\ pass\ benefit|get\ footbag\ pass\ benefits|get\ footbag\ pass\ benefit\ program|get\ footbag\ pass\ benefits\ program|receive\ footbag\ pass\ benefit|receive\ footbag\ pass\ benefits|receive\ footbag\ pass\ benefit\ program|receive\ footbag\ pass\ benefits\ program|offering\ footbag\ pass\ benefit|offering\ footbag\ pass\ benefits|offering\ footbag\ pass\ benefit\ program|offering\ footbag\ pass\ benefits\ program|providing\ footbag\ pass\ benefit|providing\ footbag\ pass\ benefits|providing\ footbag\ pass\ benefit\ program|providing\ footbag\ pass\ benefits\ program|featuring\ footbag\ pass\ benefit|featuring\ footbag\ pass\ benefits|featuring\ footbag\ pass\ benefit\ program|featuring\ footbag\ pass\ benefits\ program|footbag\ pass\ benefit\ \&\ rewards|footbag\ pass\ benefits\ \&\ rewards|footbag\ pass\ benefit\ \+\ rewards|footbag\ pass\ benefits\ \+\ rewards|footbag\ pass\ benefit\ \&\ savings|footbag\ pass\ benefits\ \&\ savings|footbag\ pass\ benefit\ \+\ savings|footbag\ pass\ benefits\ \+\ savings|footbag\ pass\ benefit\ \&\ discounts|footbag\ pass\ benefits\ \&\ discounts|footbag\ pass\ benefit\ \+\ discounts|footbag\ pass\ benefits\ \+\ discounts|‹footbag\ pass\ benefit›|‹footbag\ pass\ benefits›|„footbag\ pass\ benefit“|„footbag\ pass\ benefits“|〈footbag\ pass\ benefit〉|〈footbag\ pass\ benefits〉|​footbag\ pass\ benefit|​footbag\ pass\ benefits|footbag\ pass\ benefit​|footbag\ pass\ benefits​|⁠footbag\ pass\ benefit|⁠footbag\ pass\ benefits|footbag\ pass\ benefit⁠|footbag\ pass\ benefits⁠|﻿footbag\ pass\ benefit|﻿footbag\ pass\ benefits|footbag\ pass\ benefit﻿|footbag\ pass\ benefits﻿|great\ footbag\ pass\ benefit|great\ footbag\ pass\ benefits|great\ footbag\ pass\ benefit\ program|discounted\ footbag\ pass\ benefit|discounted\ footbag\ pass\ benefits|discounted\ footbag\ pass\ benefit\ program|employer\-paid\ footbag\ pass\ benefit|employer\-paid\ footbag\ pass\ benefits|employer\-paid\ footbag\ pass\ benefit\ program|company\-paid\ footbag\ pass\ benefit|company\-paid\ footbag\ pass\ benefits|company\-paid\ footbag\ pass\ benefit\ program|exclusive\ footbag\ pass\ benefit|exclusive\ footbag\ pass\ benefits|exclusive\ footbag\ pass\ benefit\ program|premium\ footbag\ pass\ benefit|premium\ footbag\ pass\ benefits|premium\ footbag\ pass\ benefit\ program|footbag\ pass\ benefit\ after\ probation|footbag\ pass\ benefits\ after\ probation|footbag\ pass\ benefit\ for\ part\-time\ employees|footbag\ pass\ benefits\ for\ part\-time\ employees|footbag\ pass\ benefit\ for\ full\-time\ employees|footbag\ pass\ benefits\ for\ full\-time\ employees|footbag\ pass\ benefit\?\?|footbag\ pass\ benefits\?\?|footbag\ pass\ benefits!\?|footbag\ pass\ benefit\ for\ customers|footbag\ pass\ benefits\ for\ customers|footbag\ pass\ benefit\ for\ clients|footbag\ pass\ benefits\ for\ clients|footbag\ pass\ benefits\ for\ members|footbag\ pass\ benefit\ for\ subscribers|footbag\ pass\ benefits\ for\ subscribers|footbag\ pass\ benefit\ for\ patrons|footbag\ pass\ benefits\ for\ patrons|footbag\ pass\ benefit\ for\ shoppers|footbag\ pass\ benefits\ for\ shoppers|footbag\ pass\ benefit\ for\ buyers|footbag\ pass\ benefits\ for\ buyers|footbag\ pass\ benefit\ for\ users|footbag\ pass\ benefits\ for\ users|footbag\ pass\ benefit\ studio|footbag\ pass\ benefits\ studio|footbag\ pass\ benefit\ gymnasium|footbag\ pass\ benefits\ gymnasium|footbag\ pass\ benefit\ courtyard|footbag\ pass\ benefits\ courtyard|footbag\ pass\ benefit\ garden|footbag\ pass\ benefits\ garden|footbag\ pass\ benefit\ rooftop|footbag\ pass\ benefits\ rooftop|footbag\ pass\ benefit\ clubhouse|footbag\ pass\ benefits\ clubhouse|footbag\ pass\ benefit\ lodge|footbag\ pass\ benefits\ lodge|footbag\ pass\ benefit\ resort|footbag\ pass\ benefits\ resort|footbag\ pass\ benefit\ \$5000|footbag\ pass\ benefits\ \$5000|footbag\ pass\ benefit\ worth\ \$5000|footbag\ pass\ benefits\ worth\ \$5000|footbag\ pass\ benefit\ up\ to\ \$5000|footbag\ pass\ benefits\ up\ to\ \$5000|footbag\ pass\ benefit\ \$925|footbag\ pass\ benefits\ \$925|footbag\ pass\ benefit\ \$975|footbag\ pass\ benefits\ \$975|footbag\ pass\ benefit\ per\ annum|footbag\ pass\ benefits\ per\ annum|footbag\ pass\ benefit\ each\ trimester|footbag\ pass\ benefits\ each\ trimester|footbag\ pass\ benefit\ per\ trimester|footbag\ pass\ benefits\ per\ trimester|footbag\ pass\ benefit\ every\ academic\ year|footbag\ pass\ benefits\ every\ academic\ year|footbag\ pass\ benefit\ each\ academic\ year|footbag\ pass\ benefits\ each\ academic\ year|claim\ footbag\ pass\ benefit|claim\ footbag\ pass\ benefits|redeem\ footbag\ pass\ benefit|redeem\ footbag\ pass\ benefits|unlock\ footbag\ pass\ benefit|unlock\ footbag\ pass\ benefits|access\ footbag\ pass\ benefit|access\ footbag\ pass\ benefits|explore\ footbag\ pass\ benefit|explore\ footbag\ pass\ benefits|discover\ footbag\ pass\ benefit|discover\ footbag\ pass\ benefits|footbag\ pass\ benefit\ \&\ bonuses|footbag\ pass\ benefits\ \&\ bonuses|footbag\ pass\ benefit\ \+\ bonuses|footbag\ pass\ benefits\ \+\ bonuses|footbag\ pass\ benefit\ \&\ offers|footbag\ pass\ benefits\ \&\ offers|footbag\ pass\ benefit\ \+\ offers|footbag\ pass\ benefits\ \+\ offers|footbag\ pass\ benefit\ \&\ deals|footbag\ pass\ benefits\ \&\ deals|footbag\ pass\ benefit\ \+\ deals|footbag\ pass\ benefits\ \+\ deals|《footbag\ pass\ benefit》|《footbag\ pass\ benefits》|「footbag\ pass\ benefit」|「footbag\ pass\ benefits」|【footbag\ pass\ benefit】|【footbag\ pass\ benefits】|footbag\ pass\ benefit%|footbag\ pass\ benefits%|amazing\ footbag\ pass\ benefit|amazing\ footbag\ pass\ benefits|amazing\ footbag\ pass\ benefit\ program|wonderful\ footbag\ pass\ benefit|wonderful\ footbag\ pass\ benefits|wonderful\ footbag\ pass\ benefit\ program|outstanding\ footbag\ pass\ benefit|outstanding\ footbag\ pass\ benefits|outstanding\ footbag\ pass\ benefit\ program|exceptional\ footbag\ pass\ benefit|exceptional\ footbag\ pass\ benefits|exceptional\ footbag\ pass\ benefit\ program|special\ footbag\ pass\ benefit|special\ footbag\ pass\ benefits|special\ footbag\ pass\ benefit\ program|unique\ footbag\ pass\ benefit|unique\ footbag\ pass\ benefits|unique\ footbag\ pass\ benefit\ program|\$200\ footbag\ pass\ benefit|\$200\ footbag\ pass\ benefits|\$500\ footbag\ pass\ benefit|\$500\ footbag\ pass\ benefits|footbag\ pass\ benefit\ up\ to\ \$500|footbag\ pass\ benefits\ up\ to\ \$500|footbag\ pass\ benefit\ on\ fridays|footbag\ pass\ benefits\ on\ fridays|footbag\ pass\ benefit\ on\ weekends|footbag\ pass\ benefits\ on\ weekends|footbag\ pass\ benefit\ every\ friday|footbag\ pass\ benefit\ each\ friday|footbag\ pass\ benefit\ for\ athletes|footbag\ pass\ benefits\ for\ athletes|footbag\ pass\ benefit\ for\ players|footbag\ pass\ benefits\ for\ players|footbag\ pass\ benefit\ for\ coaches|footbag\ pass\ benefits\ for\ coaches|footbag\ pass\ benefit\ for\ referees|footbag\ pass\ benefits\ for\ referees|footbag\ pass\ benefit\ for\ spectators|footbag\ pass\ benefits\ for\ spectators|footbag\ pass\ benefit\ for\ fans|footbag\ pass\ benefits\ for\ fans|footbag\ pass\ benefit\ for\ supporters|footbag\ pass\ benefits\ for\ supporters|footbag\ pass\ benefit\ field|footbag\ pass\ benefits\ field|footbag\ pass\ benefit\ court|footbag\ pass\ benefits\ court|footbag\ pass\ benefit\ pitch|footbag\ pass\ benefits\ pitch|footbag\ pass\ benefit\ rink|footbag\ pass\ benefits\ rink|footbag\ pass\ benefit\ pool|footbag\ pass\ benefits\ pool|footbag\ pass\ benefit\ track|footbag\ pass\ benefits\ track|footbag\ pass\ benefit\ trail|footbag\ pass\ benefits\ trail|footbag\ pass\ benefit\ beach|footbag\ pass\ benefits\ beach|footbag\ pass\ benefit\ \$5500|footbag\ pass\ benefits\ \$5500|footbag\ pass\ benefit\ worth\ \$5500|footbag\ pass\ benefits\ worth\ \$5500|footbag\ pass\ benefit\ up\ to\ \$5500|footbag\ pass\ benefits\ up\ to\ \$5500|footbag\ pass\ benefit\ \$1025|footbag\ pass\ benefits\ \$1025|footbag\ pass\ benefit\ \$1075|footbag\ pass\ benefits\ \$1075|footbag\ pass\ benefit\ each\ season|footbag\ pass\ benefits\ each\ season|footbag\ pass\ benefit\ per\ season|footbag\ pass\ benefits\ per\ season|footbag\ pass\ benefit\ every\ term|footbag\ pass\ benefits\ every\ term|footbag\ pass\ benefit\ each\ term|footbag\ pass\ benefits\ each\ term|footbag\ pass\ benefit\ per\ term|footbag\ pass\ benefits\ per\ term|join\ footbag\ pass\ benefit|join\ footbag\ pass\ benefits|try\ footbag\ pass\ benefit|try\ footbag\ pass\ benefits|book\ footbag\ pass\ benefit|book\ footbag\ pass\ benefits|reserve\ footbag\ pass\ benefit|reserve\ footbag\ pass\ benefits|schedule\ footbag\ pass\ benefit|schedule\ footbag\ pass\ benefits|attend\ footbag\ pass\ benefit|attend\ footbag\ pass\ benefits|footbag\ pass\ benefit\ \&\ prizes|footbag\ pass\ benefits\ \&\ prizes|footbag\ pass\ benefit\ \+\ prizes|footbag\ pass\ benefits\ \+\ prizes|footbag\ pass\ benefit\ \&\ gifts|footbag\ pass\ benefits\ \&\ gifts|footbag\ pass\ benefit\ \+\ gifts|footbag\ pass\ benefits\ \+\ gifts|footbag\ pass\ benefit\ \&\ treats|footbag\ pass\ benefits\ \&\ treats|footbag\ pass\ benefit\ \+\ treats|footbag\ pass\ benefits\ \+\ treats|〔footbag\ pass\ benefit〕|〔footbag\ pass\ benefits〕|『footbag\ pass\ benefit』|『footbag\ pass\ benefits』|footbag\ pass\ benefit_|footbag\ pass\ benefits_|footbag\ pass\ benefit>|footbag\ pass\ benefits>|our\ weekly\ footbag\ pass\ benefit|our\ weekly\ footbag\ pass\ benefits|our\ monthly\ footbag\ pass\ benefit|our\ monthly\ footbag\ pass\ benefits|footbag\ pass\ benefits\ of\ \$75|weekly\ footbag\ pass\ benefits\ package|footbag\ pass\ benefit\ for\ casual\ staff|footbag\ pass\ benefits\ for\ casual\ staff|footbag\ pass\ benefit\ for\ agency\ staff|footbag\ pass\ benefits\ for\ agency\ staff|footbag\ pass\ benefit\ for\ associates|footbag\ pass\ benefits\ for\ associates|footbag\ pass\ benefit\ for\ consultants|footbag\ pass\ benefits\ for\ consultants|footbag\ pass\ benefit\ for\ bar\ staff|footbag\ pass\ benefits\ for\ bar\ staff|footbag\ pass\ benefit\ for\ leadership|footbag\ pass\ benefits\ for\ leadership|footbag\ pass\ benefit\ for\ supervisors|footbag\ pass\ benefits\ for\ supervisors|footbag\ pass\ benefit\ of\ 200\ dollars|footbag\ pass\ benefits\ of\ 200\ dollars|footbag\ pass\ benefit\ for\ employees\ only|footbag\ pass\ benefits\ for\ employees\ only|footbag\ pass\ benefit\ up\ to\ \$50|footbag\ pass\ benefits\ up\ to\ \$50|footbag\ pass\ benefit\ \$50|footbag\ pass\ benefits\ \$50|footbag\ pass\ benefit\ \-\ free|footbag\ pass\ benefits\ \-\ free|footbag\ pass\ benefit\ starting\ now|footbag\ pass\ benefits\ starting\ now|unlimited\ footbag\ pass\ benefit|unlimited\ footbag\ pass\ benefits|unlimited\ footbag\ pass\ benefit\ program|full\ footbag\ pass\ benefit|full\ footbag\ pass\ benefits|full\ footbag\ pass\ benefit\ program|comprehensive\ footbag\ pass\ benefit|comprehensive\ footbag\ pass\ benefits|comprehensive\ footbag\ pass\ benefit\ program|onsite\ footbag\ pass\ benefit|onsite\ footbag\ pass\ benefits|onsite\ footbag\ pass\ benefit\ program|on\-site\ footbag\ pass\ benefit|on\-site\ footbag\ pass\ benefits|on\-site\ footbag\ pass\ benefit\ program|footbag\ pass\ benefit\ programme|footbag\ pass\ benefits\ programme|footbag\ pass\ benefit\ programmes|footbag\ pass\ benefit\ \(annual\)|footbag\ pass\ benefits\ \(annual\)|footbag\ pass\ benefit\ covered|footbag\ pass\ benefits\ covered|footbag\ pass\ benefit\ upon\ joining|footbag\ pass\ benefits\ upon\ joining|footbag\ pass\ benefit\ on\ joining|footbag\ pass\ benefit\ when\ you\ join|footbag\ pass\ benefit\ program:|footbag\ pass\ benefit\ program\?|footbag\ pass\ benefits\ program:|\*\*footbag\ pass\ benefit\ program\*\*|\*footbag\ pass\ benefit\ program\*|footbag\ pass\ benefit\ deals|footbag\ pass\ benefit\ offers|footbag\ pass\ benefits\ deals|footbag\ pass\ benefits\ offers|footbag\ pass\ benefit\ included\?|footbag\ pass\ benefits\ included\?|footbag\ passes\ benefit|footbag\ passes\ benefits|footbag\ pass\ benefit\ guaranteed|footbag\ pass\ benefits\ guaranteed|footbag\ pass\ benefit\ on\ us|footbag\ pass\ benefits\ on\ us|footbag\ pass\ benefit\ too|footbag\ pass\ benefits\ too|footbag\ pass\ benefit\ in\ pay|footbag\ pass\ benefits\ in\ pay|footbag\ pass\ benefit\ \(level\ 2\)|footbag\ pass\ benefits\ \(level\ 2\)|footbag\ pass\ benefit\ level\ 2|footbag\ pass\ benefits\ level\ 2|footbag\ pass\ benefit\ \(level\ 3\)|footbag\ pass\ benefit\ level\ 3|footbag\ pass\ benefit\ \(optional\)|footbag\ pass\ benefits\ \(optional\)|footbag\ pass\ benefit\ \(voluntary\)|footbag\ pass\ benefits\ \(voluntary\)|footbag\ pass\ benefit\ \(elective\)|footbag\ pass\ benefits\ \(elective\)|footbag\ pass\ benefit\ \(extra\)|footbag\ pass\ benefits\ \(extra\)|footbag\ pass\ benefit\ \(bonus\)|footbag\ pass\ benefits\ \(bonus\)|footbag\ pass\ benefit\ \(additional\)|footbag\ pass\ benefits\ \(additional\)|footbag\ pass\ benefit\ \(available\)|footbag\ pass\ benefits\ \(available\)|footbag\ pass\ benefit\ \(offered\)|footbag\ pass\ benefits\ \(offered\)|footbag\ pass\ benefit\ \(provided\)|footbag\ pass\ benefits\ \(provided\)|footbag\ pass\ benefit\ \(complimentary\)|footbag\ pass\ benefits\ \(complimentary\)|footbag\ pass\ benefit\ \(free\ of\ charge\)|footbag\ pass\ benefits\ \(free\ of\ charge\)|footbag\ pass\ benefit\ \(at\ no\ cost\)|footbag\ pass\ benefits\ \(at\ no\ cost\)|footbag\ pass\ benefit\ \(where\ applicable\)|footbag\ pass\ benefits\ \(where\ applicable\)|footbag\ pass\ benefit\ \(subject\ to\ availability\)|footbag\ pass\ benefits\ \(subject\ to\ availability\)|footbag\ pass\ benefit\ \(terms\ apply\)|footbag\ pass\ benefits\ \(terms\ apply\)|footbag\ pass\ benefit\ optional|footbag\ pass\ benefits\ optional|optional\ footbag\ pass\ benefit|optional\ footbag\ pass\ benefits|footbag\ pass\ optional\ benefit|footbag\ pass\ optional\ benefits|footbag\ pass\ benefit\ as\ an\ extra|footbag\ pass\ benefits\ as\ an\ extra|footbag\ pass\ benefit\ as\ a\ bonus|footbag\ pass\ benefits\ as\ a\ bonus|footbag\ pass\ benefit\ where\ applicable|footbag\ pass\ benefits\ where\ applicable|footbag\ pass\ benefit\ subject\ to\ availability|footbag\ pass\ benefits\ subject\ to\ availability|footbag\ pass\ benefit\ terms\ apply|footbag\ pass\ benefits\ terms\ apply|footbag\ pass\ benefit\ at\ no\ extra\ cost|footbag\ pass\ benefits\ at\ no\ extra\ cost|footbag\ pass\ benefit\ free\ of\ charge|footbag\ pass\ benefits\ free\ of\ charge|footbag\ pass\ benefit\ at\ no\ charge|footbag\ pass\ benefits\ at\ no\ charge|footbag\ pass\ benefit\ as\ part\ of\ compensation|footbag\ pass\ benefits\ as\ part\ of\ compensation|footbag\ pass\ benefit\ available\ now|footbag\ pass\ benefits\ available\ now|footbag\ pass\ benefit\ to\ employees|footbag\ pass\ benefits\ to\ employees|footbag\ pass\ benefit\ offering|footbag\ pass\ benefits\ offering|footbag\ pass\ benefit\ as\ well|footbag\ pass\ benefits\ as\ well|footbag\ pass\ benefit\ daily|footbag\ pass\ benefits\ daily|footbag\ pass\ benefit\ at\ work|footbag\ pass\ benefits\ at\ work|footbag\ pass\ benefit\ on\ site|footbag\ pass\ benefits\ on\ site|footbag\ pass\ benefit\ program\ at\ work|footbag\ pass\ benefit\ program\ on\ site|footbag\ pass\ benefit—included|footbag\ pass\ benefits—included|footbag\ pass\ benefit\ \&\ program|footbag\ pass\ benefits\ \&\ program|footbag\ pass\ benefit\ \(no\ cost\)|footbag\ pass\ benefits\ \(no\ cost\)|footbag\ pass\ benefit\ for\ the\ season|footbag\ pass\ benefits\ for\ the\ season|footbag\ pass\ benefit\ annual|footbag\ pass\ benefits\ annual|eligible\ for\ footbag\ pass\ benefit|eligible\ for\ footbag\ pass\ benefits|footbag\ pass\ benefit\ eligible|footbag\ pass\ benefits\ eligible|free\ footbag\ pass\ benefit\ \(optional\)|free\ footbag\ pass\ benefits\ \(optional\)|footbag\ pass\ benefit\ \(perk\)|footbag\ pass\ benefits\ \(perk\)|footbag\ pass\ benefit\ \(yearly\)|footbag\ pass\ benefits\ \(yearly\)|footbag\ pass\ benefit\ \(seasonal\)|footbag\ pass\ benefits\ \(seasonal\)|footbag\ pass\ benefit\ \(unlimited\)|footbag\ pass\ benefits\ \(unlimited\)|footbag\ pass\ benefit\ \(for\ all\)|footbag\ pass\ benefits\ \(for\ all\)|footbag\ pass\ benefit\ \(season\)|footbag\ pass\ benefits\ \(season\)|footbag\ pass\ benefit\ for\ cousin|footbag\ pass\ benefits\ for\ cousin|footbag\ pass\ benefit\ for\ son|footbag\ pass\ benefits\ for\ son|footbag\ pass\ benefit\ for\ daughter|footbag\ pass\ benefits\ for\ daughter|footbag\ pass\ benefit\ for\ brother|footbag\ pass\ benefits\ for\ brother|footbag\ pass\ benefit\ for\ sister|footbag\ pass\ benefits\ for\ sister|footbag\ pass\ benefit\ for\ husband|footbag\ pass\ benefits\ for\ husband|footbag\ pass\ benefit\ for\ wife|footbag\ pass\ benefits\ for\ wife|footbag\ pass\ benefit\ for\ niece|footbag\ pass\ benefits\ for\ niece|footbag\ pass\ benefit\ for\ nephew|footbag\ pass\ benefits\ for\ nephew|footbag\ pass\ benefit\ for\ uncle|footbag\ pass\ benefits\ for\ uncle|footbag\ pass\ benefit\ for\ aunt|footbag\ pass\ benefits\ for\ aunt|footbag\ pass\ benefit\ for\ grandchild|footbag\ pass\ benefits\ for\ grandchild|footbag\ pass\ benefit\ for\ sibling|footbag\ pass\ benefits\ for\ sibling|footbag\ pass\ benefit\ for\ parent|footbag\ pass\ benefits\ for\ parent|footbag\ pass\ benefit\ for\ mother|footbag\ pass\ benefits\ for\ mother|footbag\ pass\ benefit\ for\ father|footbag\ pass\ benefits\ for\ father|footbag\ pass\ benefit\ for\ child|footbag\ pass\ benefits\ for\ child|footbag\ pass\ benefit\ for\ spouse|footbag\ pass\ benefits\ for\ spouse|footbag\ pass\ benefit\ for\ partner|footbag\ pass\ benefits\ for\ partner|footbag\ pass\ benefit\ for\ dependent|footbag\ pass\ benefits\ for\ dependent|footbag\ pass\ benefit\ for\ retiree|footbag\ pass\ benefits\ for\ retiree|footbag\ pass\ benefit\ for\ veteran|footbag\ pass\ benefits\ for\ veteran|footbag\ pass\ benefit\ for\ senior|footbag\ pass\ benefits\ for\ senior|footbag\ pass\ benefit\ for\ grandparent|footbag\ pass\ benefits\ for\ grandparent|footbag\ pass\ benefit\ for\ toddler|footbag\ pass\ benefits\ for\ toddler|footbag\ pass\ benefit\ for\ infant|footbag\ pass\ benefits\ for\ infant|footbag\ pass\ benefit\ for\ baby|footbag\ pass\ benefits\ for\ baby|footbag\ pass\ benefit\ for\ teen|footbag\ pass\ benefits\ for\ teen|footbag\ pass\ benefit\ for\ teenager|footbag\ pass\ benefits\ for\ teenager|footbag\ pass\ benefit\ for\ adult|footbag\ pass\ benefits\ for\ adult|footbag\ pass\ benefit\ for\ woman|footbag\ pass\ benefits\ for\ woman|footbag\ pass\ benefit\ for\ man|footbag\ pass\ benefits\ for\ man|footbag\ pass\ benefit\ for\ girl|footbag\ pass\ benefits\ for\ girl|footbag\ pass\ benefit\ for\ boy|footbag\ pass\ benefits\ for\ boy|footbag\ pass\ benefit\ for\ your\ family|footbag\ pass\ benefits\ for\ your\ family|footbag\ pass\ benefit\ for\ family|footbag\ pass\ benefits\ for\ family|footbag\ pass\ benefit\ for\ your\ friends|footbag\ pass\ benefits\ for\ your\ friends|footbag\ pass\ benefit\ program\ included|footbag\ pass\ benefits\ program\ included|footbag\ pass\ benefit\ package\ included|footbag\ pass\ benefits\ package\ included|footbag\ pass\ benefit\ plan\ included|footbag\ pass\ benefits\ plan\ included|footbag\ pass\ benefit\ for\ coworkers|footbag\ pass\ benefits\ for\ coworkers|footbag\ pass\ benefit\ for\ co\-workers|footbag\ pass\ benefits\ for\ co\-workers|footbag\ pass\ benefit\ for\ coworker|footbag\ pass\ benefits\ for\ coworker|footbag\ pass\ benefit\ tomorrow|footbag\ pass\ benefits\ tomorrow|footbag\ pass\ benefit\ forever|footbag\ pass\ benefits\ forever|footbag\ pass\ benefit\ plus|footbag\ pass\ benefits\ plus|footbag\ pass\ benefit\ tonight|footbag\ pass\ benefits\ tonight|footbag\ pass\ benefit\ always|footbag\ pass\ benefits\ always|footbag\ pass\ benefit\ gym|footbag\ pass\ benefits\ gym|footbag\ pass\ benefit\ \(gym\)|footbag\ pass\ benefits\ \(gym\)|footbag\ pass\ benefit\ for\ friend|footbag\ pass\ benefits\ for\ friend|footbag\ pass\ benefit\ for\ friends|footbag\ pass\ benefits\ for\ friends|footbag\ pass\ benefit\ for\ grandma|footbag\ pass\ benefits\ for\ grandma|footbag\ pass\ benefit\ for\ grandpa|footbag\ pass\ benefits\ for\ grandpa|footbag\ pass\ benefit\ for\ roommate|footbag\ pass\ benefits\ for\ roommate|footbag\ pass\ benefit\ for\ boyfriend|footbag\ pass\ benefits\ for\ boyfriend|footbag\ pass\ benefit\ for\ girlfriend|footbag\ pass\ benefits\ for\ girlfriend|footbag\ pass\ benefit\ of\ \$650|footbag\ pass\ benefits\ of\ \$650|footbag\ pass\ benefit\ worth\ \$650|footbag\ pass\ benefits\ worth\ \$650|footbag\ pass\ benefit\ up\ to\ \$650|footbag\ pass\ benefits\ up\ to\ \$650|footbag\ pass\ benefit\ \$650|footbag\ pass\ benefits\ \$650|footbag\ pass\ benefit\ of\ \$750|footbag\ pass\ benefits\ of\ \$750|footbag\ pass\ benefit\ worth\ \$750|footbag\ pass\ benefits\ worth\ \$750|footbag\ pass\ benefit\ up\ to\ \$750|footbag\ pass\ benefits\ up\ to\ \$750|footbag\ pass\ benefit\ \$750|footbag\ pass\ benefits\ \$750|footbag\ pass\ benefit\ of\ \$850|footbag\ pass\ benefits\ of\ \$850|footbag\ pass\ benefit\ worth\ \$850|footbag\ pass\ benefits\ worth\ \$850|footbag\ pass\ benefit\ up\ to\ \$850|footbag\ pass\ benefits\ up\ to\ \$850|footbag\ pass\ benefit\ \$850|footbag\ pass\ benefits\ \$850|footbag\ pass\ benefit\ \(pool\)|footbag\ pass\ benefits\ \(pool\)|footbag\ pass\ benefit\ \(court\)|footbag\ pass\ benefits\ \(court\)|footbag\ pass\ benefit\ \(field\)|footbag\ pass\ benefits\ \(field\)|footbag\ pass\ benefit\ \(track\)|footbag\ pass\ benefits\ \(track\)|footbag\ pass\ benefit\ \(rink\)|footbag\ pass\ benefits\ \(rink\)|footbag\ pass\ benefit\ \(studio\)|footbag\ pass\ benefits\ \(studio\)|footbag\ pass\ benefit"|footbag\ pass\ benefits"|footbag\ pass\ benefit'|footbag\ pass\ benefits'|footbag\ pass\ benefit\]|footbag\ pass\ benefits\]|footbag\ pass\ benefit\}|footbag\ pass\ benefits\}|footbag\ pass\ benefit”|footbag\ pass\ benefits”|footbag\ pass\ benefit’|footbag\ pass\ benefits’|footbag\ pass\ benefit»|footbag\ pass\ benefits»|employer\ footbag\ pass\ benefit|employer\ footbag\ pass\ benefits|footbag\ pass\ benefit\ paid|footbag\ pass\ benefits\ paid|footbag\ pass\ benefit\ quarterly|footbag\ pass\ benefits\ quarterly|footbag\ pass\ benefit\ 2x\ a\ month|footbag\ pass\ benefits\ 2x\ a\ month|footbag\ pass\ benefit\ 2x\ per\ month|footbag\ pass\ benefits\ 2x\ per\ month|footbag\ pass\ benefit\ 2x\ monthly|footbag\ pass\ benefits\ 2x\ monthly|\-\ footbag\ pass\ benefit|\-\ footbag\ pass\ benefits|•\ footbag\ pass\ benefit|•\ footbag\ pass\ benefits|·\ footbag\ pass\ benefit|·\ footbag\ pass\ benefits|footbag\ pass\ benefit\ —|footbag\ pass\ benefits\ —|footbag\ pass\ benefit\ •|footbag\ pass\ benefits\ •|footbag\ pass\ benefit\ \(sauna\)|footbag\ pass\ benefits\ \(sauna\)|footbag\ pass\ benefit\ \(spa\)|footbag\ pass\ benefits\ \(spa\)|footbag\ pass\ benefit\ sauna|footbag\ pass\ benefits\ sauna|footbag\ pass\ benefit\ spa|footbag\ pass\ benefits\ spa|footbag\ pass\ benefit\ for\ pets|footbag\ pass\ benefits\ for\ pets|footbag\ pass\ benefit\ for\ pet|footbag\ pass\ benefits\ for\ pet|footbag\ pass\ benefit\ plus\ perks|footbag\ pass\ benefits\ plus\ perks|footbag\ pass\ benefit\ plus\ benefits|footbag\ pass\ benefits\ plus\ benefits|footbag\ pass\ benefit\ plus\ extras|footbag\ pass\ benefits\ plus\ extras|footbag\ pass\ benefit\ plus\ rewards|footbag\ pass\ benefits\ plus\ rewards|footbag\ pass\ benefit\ plus\ bonuses|footbag\ pass\ benefits\ plus\ bonuses|footbag\ pass\ benefit\ of\ \$450|footbag\ pass\ benefits\ of\ \$450|footbag\ pass\ benefit\ worth\ \$450|footbag\ pass\ benefits\ worth\ \$450|footbag\ pass\ benefit\ up\ to\ \$450|footbag\ pass\ benefits\ up\ to\ \$450|footbag\ pass\ benefit\ \$450|footbag\ pass\ benefits\ \$450|footbag\ pass\ benefit\ of\ \$550|footbag\ pass\ benefits\ of\ \$550|footbag\ pass\ benefit\ worth\ \$550|footbag\ pass\ benefits\ worth\ \$550|footbag\ pass\ benefit\ up\ to\ \$550|footbag\ pass\ benefits\ up\ to\ \$550|footbag\ pass\ benefit\ \$550|footbag\ pass\ benefits\ \$550|footbag\ pass\ benefit\ of\ \$350|footbag\ pass\ benefits\ of\ \$350|footbag\ pass\ benefit\ worth\ \$350|footbag\ pass\ benefits\ worth\ \$350|footbag\ pass\ benefit\ up\ to\ \$350|footbag\ pass\ benefits\ up\ to\ \$350|footbag\ pass\ benefit\ \$350|footbag\ pass\ benefits\ \$350|\$350\ footbag\ pass\ benefit|\$350\ footbag\ pass\ benefits|up\ to\ \$350\ footbag\ pass\ benefit|up\ to\ \$350\ footbag\ pass\ benefits|footbag\ pass\ benefit\ of\ \$1050|footbag\ pass\ benefits\ of\ \$1050|footbag\ pass\ benefit\ worth\ \$1050|footbag\ pass\ benefits\ worth\ \$1050|footbag\ pass\ benefit\ up\ to\ \$1050|footbag\ pass\ benefits\ up\ to\ \$1050|footbag\ pass\ benefit\ \$1050|footbag\ pass\ benefits\ \$1050|\$1050\ footbag\ pass\ benefit|\$1050\ footbag\ pass\ benefits|up\ to\ \$1050\ footbag\ pass\ benefit|up\ to\ \$1050\ footbag\ pass\ benefits|footbag\ pass\ benefit\ for\ dogs|footbag\ pass\ benefits\ for\ dogs|footbag\ pass\ benefit\ for\ cats|footbag\ pass\ benefits\ for\ cats|footbag\ pass\ benefit\ for\ pet\ owners|footbag\ pass\ benefits\ for\ pet\ owners|footbag\ pass\ benefit\ \(dogs\)|footbag\ pass\ benefits\ \(dogs\)|footbag\ pass\ benefit\ \(cats\)|footbag\ pass\ benefits\ \(cats\)|footbag\ pass\ benefit\ 3x\ a\ month|footbag\ pass\ benefits\ 3x\ a\ month|footbag\ pass\ benefit\ 3x\ per\ month|footbag\ pass\ benefits\ 3x\ per\ month|footbag\ pass\ benefit\ 3x\ monthly|footbag\ pass\ benefits\ 3x\ monthly|footbag\ pass\ benefit\ twice\ per\ month|footbag\ pass\ benefits\ twice\ per\ month|footbag\ pass\ benefit\ once\ per\ month|footbag\ pass\ benefits\ once\ per\ month|footbag\ pass\ benefit\ for\ teams|footbag\ pass\ benefits\ for\ teams|footbag\ pass\ benefit\ for\ the\ teams|footbag\ pass\ benefits\ for\ the\ teams|footbag\ pass\ benefit\ payment|footbag\ pass\ benefits\ payment|footbag\ pass\ benefit\ payments|footbag\ pass\ benefits\ payments|footbag\ pass\ benefit\ contribution|footbag\ pass\ benefits\ contribution|footbag\ pass\ benefit\ contributions|footbag\ pass\ benefits\ contributions|footbag\ pass\ benefit\ program\ \$400|footbag\ pass\ benefits\ program\ \$400|footbag\ pass\ benefit\ package\ \$400|footbag\ pass\ benefits\ package\ \$400|footbag\ pass\ benefit\ plan\ \$400|footbag\ pass\ benefits\ plan\ \$400|footbag\ pass\ benefit\ program\ worth\ \$400|footbag\ pass\ benefits\ program\ worth\ \$400|footbag\ pass\ benefit\ package\ worth\ \$400|footbag\ pass\ benefits\ package\ worth\ \$400|free\ footbag\ pass\ benefit\ \$400|free\ footbag\ pass\ benefits\ \$400|footbag\ pass\ benefit\ for\ staff\?|footbag\ pass\ benefits\ for\ staff\?|footbag\ pass\ benefit\ for\ employees\?|footbag\ pass\ benefits\ for\ employees\?|footbag\ pass\ benefit\ for\ staff:|footbag\ pass\ benefits\ for\ staff:|footbag\ pass\ benefit\ for\ employees:|footbag\ pass\ benefits\ for\ employees:|footbag\ pass\ benefit\ for\ team\?|footbag\ pass\ benefits\ for\ team\?|footbag\ pass\ benefit\ for\ teams\?|footbag\ pass\ benefits\ for\ teams\?|footbag\ pass\ benefits\ for\ directors|footbag\ pass\ benefits\ on\ joining|the\ footbag\ pass\ benefits\ for\ employees|footbag\ pass\ benefits\ package\ provided|footbag\ pass\ benefits\ for\ gig\ workers|footbag\ pass\ benefits\ worth\ \$200|footbag\ pass\ benefits\ program\ on\ site|footbag\ pass\ benefit\ \$250|footbag\ pass\ benefit\ for\ ferrets|footbag\ pass\ benefits\ for\ ferrets|footbag\ pass\ benefit\ administration|footbag\ pass\ benefits\ administration|footbag\ pass\ benefit\ provided\ monthly|footbag\ pass\ benefits\ provided\ monthly|footbag\ pass\ benefits\ for\ nurses|footbag\ pass\ benefits\ for\ drivers|footbag\ pass\ benefit\ for\ all\ nurses|footbag\ pass\ benefits\ for\ all\ nurses|footbag\ pass\ benefit\ of\ \$12345|footbag\ pass\ benefits\ of\ \$12345|footbag\ pass\ benefit\ worth\ \$12345|footbag\ pass\ benefits\ worth\ \$12345|footbag\ pass\ benefit\ up\ to\ \$12345|footbag\ pass\ benefits\ up\ to\ \$12345|footbag\ pass\ benefit\ \$12345|footbag\ pass\ benefits\ \$12345|\$12345\ footbag\ pass\ benefit|\$12345\ footbag\ pass\ benefits|up\ to\ \$12345\ footbag\ pass\ benefit|up\ to\ \$12345\ footbag\ pass\ benefits)[.!)]?$/.test(x));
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
