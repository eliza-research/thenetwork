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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:kubb\ ticket\ benefit|kubb\ ticket\ benefit\ program|kubb\ ticket\ provided\ benefit|kubb\ ticket\ allowance\ benefit|kubb\ ticket\ stipend\ benefit|kubb\ ticket\ coverage\ benefit|kubb\ ticket\ perk\ benefit\ program|kubb\ ticket\ access\ benefit\ program|kubb\ ticket\ benefit\ provided|employee\ kubb\ ticket\ benefit|kubb\ ticket\ benefit\ program\ provided|kubb\ ticket\ benefits|kubb\ ticket\ benefit\ included|kubb\ ticket\ benefit\ package|includes\ kubb\ ticket\ benefit|free\ kubb\ ticket\ benefit|kubb\ ticket\ benefit\-program|kubb\-ticket\ benefit\-program|kubb\ ticket\ benefit\ plan|kubb\ ticket\ benefit\ offered|kubb\ ticket\ benefits\ program|kubb\ ticket\-benefit|kubb\-ticket\ benefit|kubb\-ticket\-benefit|kubb\ ticket\-benefit\ program|kubb\ ticket\ benefits\ package|employee\ kubb\ ticket\ benefits|kubb\ ticket\ benefits\ included|kubb\-ticket\ benefits|kubb\ ticket\ benefits\ plan|kubb\ ticket\ benefits\ offered|includes\ kubb\ ticket\ benefits|free\ kubb\ ticket\ benefits|a\ kubb\ ticket\ benefit|the\ kubb\ ticket\ benefit|\(kubb\ ticket\ benefit\)|kubb\ ticket\ benefit\?|kubb\ ticket\ benefit:|kubb\ ticket\ benefits\ program\ provided|kubb–ticket\ benefit|a\ kubb\ ticket\ benefits|the\ kubb\ ticket\ benefits|free\ kubb\ ticket\ benefits\ program|includes\ kubb\ ticket\ benefit\ program|free\ kubb\ ticket\ benefit\ program|kubb\ ticket\ benefit\ available|kubb\ ticket\ benefits\ available|employee\ kubb\ ticket\ benefits\ program|our\ kubb\ ticket\ benefit|with\ kubb\ ticket\ benefit|kubb\ ticket–benefit|kubb\ ticket\ benefit\ for\ employees|kubb\ ticket\ benefits\ for\ employees|kubb\ ticket\ benefit\ for\ all\ employees|kubb\ ticket\ benefits\ for\ all\ employees|kubb\ ticket\ benefit\ for\ staff|kubb\ ticket\ benefits\ for\ staff|kubb\ ticket\ benefit\ for\ all\ staff|kubb\ ticket\ benefits\ for\ all\ staff|kubb—ticket\ benefit|kubb\ ticket—benefit|kubb—ticket\ benefits|kubb\ ticket—benefits|kubb–ticket\ benefits|kubb\ ticket–benefits|kubb\ ticket\-benefits|kubb\-ticket\-benefits|kubb\ ticket\-benefits\ program|kubb\-ticket\ benefits\ program|kubb\-ticket\ benefit\ program|kubb\-ticket\ benefit\ plan|kubb\-ticket\ benefits\ plan|kubb\ ticket\ benefit\ programs|kubb\ ticket\ benefits\ programs|kubb\ ticket\ benefits\-program|kubb–ticket\ benefit\ program|kubb—ticket\ benefit\ program|a\ kubb\ ticket\ benefit\ program|the\ kubb\ ticket\ benefit\ program|a\ kubb\ ticket\ benefits\ program|kubb–ticket–benefit|kubb–ticket–benefits|kubb—ticket—benefit|kubb\ ticket\ benefit\ for\ team|kubb\ ticket\ benefits\ for\ team|kubb\ ticket\ benefit\ for\ the\ team|kubb\ ticket\ benefits\ for\ the\ team|including\ kubb\ ticket\ benefit|including\ kubb\ ticket\ benefits|includes\ a\ kubb\ ticket\ benefit|includes\ the\ kubb\ ticket\ benefit|including\ a\ kubb\ ticket\ benefit|including\ the\ kubb\ ticket\ benefit|your\ kubb\ ticket\ benefit|kubb\ ticket\ benefit\ packages|kubb\ ticket\ benefit\ plans|kubb\ ticket\ benefits\ packages|kubb\ ticket\ benefits\ plans|kubb\ ticket\ benefit\ for\ everyone|kubb\ ticket\ benefits\ for\ everyone|kubb\ ticket\ benefit\ for\ members|kubb\ ticket\ benefit\ for\ workers|kubb—ticket—benefits|kubb\ ticket\ benefit\ for\ team\ members|kubb\ ticket\ benefits\ for\ team\ members|kubb\ ticket\ benefit\ for\ the\ team\ members|kubb\ ticket\ benefit\ for\ all\ team\ members|kubb\ ticket\ benefit\ for\ colleagues|kubb\ ticket\ benefits\ for\ colleagues|kubb\ ticket\ benefit\ for\ teammates|kubb\ ticket\ benefits\ for\ teammates|kubb\ ticket\ benefits\ for\ workers|kubb\ ticket\ benefit\ for\ all\ workers|kubb\ ticket\ benefit\ for\ personnel|kubb\ ticket\ benefits\ for\ personnel|kubb\ ticket\ benefits\ for\ all\ workers|kubb\ ticket\ benefit\ for\ all\ colleagues|kubb\ ticket\ benefits\ for\ all\ colleagues|kubb\ ticket\ benefit\ for\ all\ teammates|kubb\ ticket\ benefits\ for\ all\ teammates|kubb\ ticket\ benefit\ for\ all\ personnel|kubb\ ticket\ benefits\ for\ all\ personnel|kubb\ ticket\ benefits\ for\ all\ members|kubb\ ticket\ benefit\ for\ all\ members|kubb\ ticket\ benefit\ program\ for\ employees|kubb\ ticket\ benefits\ program\ for\ employees|kubb\ ticket\ benefit\ plan\ for\ staff|kubb\ ticket\ benefits\ plan\ for\ staff|kubb\ ticket\ benefit\ program\ for\ staff|kubb\ ticket\ benefit\ plan\ for\ employees|kubb\ ticket\ benefits\ program\ for\ staff|kubb\ ticket\ benefits\ plan\ for\ employees|kubb\ ticket\ benefit\ for\ our\ staff|kubb\ ticket\ benefits\ for\ our\ staff|kubb\ ticket\ benefit\ for\ our\ team|kubb\ ticket\ benefits\ for\ our\ team|kubb\ ticket\ benefit\ for\ our\ employees|employee\ kubb\ ticket\ benefit\ program|employee\ kubb\ ticket\ benefit\ plan|employees\ kubb\ ticket\ benefit\ program|staff\ kubb\ ticket\ benefit\ program|monthly\ kubb\ ticket\ benefit|monthly\ kubb\ ticket\ benefits|monthly\ kubb\ ticket\ benefit\ program|monthly\ kubb\ ticket\ benefits\ program|monthly\ kubb\ ticket\ benefit\ plan|monthly\ kubb\ ticket\ benefits\ plan|free\ kubb\ ticket\ benefit\ plan|free\ kubb\ ticket\ benefits\ plan|kubb\ ticket\ benefit\ plan\ provided|kubb\ ticket\ benefits\ plan\ provided|kubb\ ticket\ benefit\ package\ provided|our\ kubb\ ticket\ benefits|kubb\-ticket\ benefit\ for\ staff|kubb\-ticket\ benefits\ for\ staff|kubb\-ticket\ benefit\ for\ employees|kubb\-ticket\ benefit\ for\ team|kubb\-ticket\ benefit\ for\ all\ employees|kubb\-ticket\ benefit\ for\ all\ staff|kubb\ ticket\ benefit\ for\ contractors|kubb\ ticket\ benefits\ for\ contractors|kubb\ ticket\ benefit\ scheme|kubb\ ticket\ benefits\ scheme|a\ kubb\-ticket\-benefit|a\ kubb\-ticket\ benefit|a\ kubb\ ticket\-benefit|the\ kubb\-ticket\-benefit|the\ kubb\-ticket\ benefits|the\ kubb\ ticket\-benefits|the\ kubb\-ticket\-benefits|kubb\-ticket\ benefits\ programs|kubb\-ticket\-benefits\ programs|kubb\ ticket\-benefits\ programs|annual\ kubb\ ticket\ benefit|annual\ kubb\ ticket\ benefits|annual\ kubb\ ticket\ benefit\ program|annual\ kubb\ ticket\ benefit\ plan|kubb\ ticket\ benefit\ for\ interns|kubb\ ticket\ benefits\ for\ interns|kubb\ ticket\ benefit\ program\ for\ interns|generous\ kubb\ ticket\ benefit|generous\ kubb\ ticket\ benefits|kubb\ ticket\ benefit\ for\ you|kubb\ ticket\ benefits\ for\ you|with\ a\ kubb\ ticket\ benefit|with\ a\ kubb\ ticket\ benefits|kubb\ ticket\ benefit\ program\ for\ team|kubb\ ticket\ benefits\ program\ for\ team|kubb\ ticket\ benefit\ plan\ for\ team|kubb\ ticket\ benefits\ plan\ for\ team|kubb\ ticket\ benefit\ program\ for\ the\ team|kubb\ ticket\ benefit\ plan\ for\ the\ team|kubb\ ticket\ benefit\ program\ for\ our\ team|kubb\ ticket\ benefit\ plan\ for\ our\ team|kubb\ ticket\ benefit\ package\ for\ team|kubb\ ticket\ benefits\ package\ for\ team|kubb\ ticket\ benefit\ programs\ for\ team|kubb\ ticket\ benefit\ plans\ for\ team|kubb\ ticket\ benefit\ for\ new\ hires|kubb\ ticket\ benefits\ for\ new\ hires|kubb\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ kubb\ ticket\ benefit|quarterly\ kubb\ ticket\ benefits|quarterly\ kubb\ ticket\ benefit\ program|quarterly\ kubb\ ticket\ benefit\ plan|kubb\ tickets\ benefit|kubb\ tickets\ benefits|kubb\ ticket\ benefit\ monthly|kubb\ ticket\ benefits\ monthly|wellness\ kubb\ ticket\ benefit|kubb\ ticket\ benefit\.\.\.|kubb\ ticket\ benefit\ program\ for\ all\ employees|kubb\ ticket\ benefit\ plan\ for\ all\ staff|kubb\ ticket\ benefit\ package\ for\ employees|kubb\ ticket\ benefit\ program\ for\ contractors|kubb\ ticket\ benefit\ scheme\ for\ employees|kubb\ ticket\ benefit\ available\ for\ employees|kubb\ ticket\ benefit\ included\ for\ staff|kubb\ ticket\ benefit\ stipend|kubb\ ticket\ benefit\ of\ \$100|kubb\ ticket\ benefits\ program\ for\ all\ employees|kubb\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ kubb\ ticket\ benefit|free\ monthly\ kubb\ ticket\ benefits|monthly\ free\ kubb\ ticket\ benefit|free\ weekly\ kubb\ ticket\ benefit|free\ annual\ kubb\ ticket\ benefit|free\ quarterly\ kubb\ ticket\ benefit|weekly\ kubb\ ticket\ benefit|weekly\ kubb\ ticket\ benefits|daily\ kubb\ ticket\ benefit|daily\ kubb\ ticket\ benefits|generous\ kubb\ ticket\ benefit\ program|generous\ kubb\ ticket\ benefits\ program|generous\ kubb\ ticket\ benefit\ plan|generous\ kubb\ ticket\ benefit\ package|monthly\ kubb\ ticket\ benefit\ package|monthly\ kubb\ ticket\ benefits\ package|annual\ kubb\ ticket\ benefit\ package|quarterly\ kubb\ ticket\ benefit\ package|weekly\ kubb\ ticket\ benefit\ package|monthly\ kubb\ ticket\ stipend\ benefit|kubb\ ticket\ benefit\ entitlement|kubb\ ticket\ benefits\ entitlement|kubb\ ticket\ benefit\ offer|kubb\ ticket\ benefits\ offer|kubb\ ticket\ benefit\ perk|kubb\ ticket\ benefits\ perk|kubb\ ticket\ benefit\ available\ for\ staff|kubb\ ticket\ benefit\ \(included\)|kubb\ ticket\ benefits\ \(included\)|free\ kubb\ ticket\ benefit\ for\ staff|free\ kubb\ ticket\ benefits\ for\ staff|free\ kubb\ ticket\ benefit\ for\ employees|free\ kubb\ ticket\ benefits\ for\ employees|free\ kubb\ ticket\ benefit\ for\ team|free\ kubb\ ticket\ benefit\ for\ all\ staff|free\ kubb\ ticket\ benefit\ for\ our\ staff|free\ kubb\ ticket\ benefit\ for\ our\ team|our\ kubb\ ticket\ benefit\ program|our\ kubb\ ticket\ benefits\ program|our\ kubb\ ticket\ benefit\ plan|our\ kubb\ ticket\ benefits\ plan|our\ kubb\ ticket\ benefit\ package|our\ kubb\ ticket\ benefits\ package|your\ kubb\ ticket\ benefit\ program|your\ kubb\ ticket\ benefit\ plan|kubb\ ticket\ benefit\ for\ remote\ staff|kubb\ ticket\ benefits\ for\ remote\ staff|kubb\ ticket\ benefit\ for\ remote\ employees|kubb\ ticket\ benefits\ for\ remote\ employees|kubb\ ticket\ benefit\ for\ remote\ team|kubb\ ticket\ benefit\ for\ remote\ workers|kubb\ ticket\ benefit\ for\ remote\ team\ members|remote\ kubb\ ticket\ benefit|remote\ kubb\ ticket\ benefits|remote\ kubb\ ticket\ benefit\ program|kubb\ ticket\ benefit\ for\ hybrid\ staff|kubb\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ kubb\ ticket\ benefit|kubb\ ticket\ benefit\ for\ on\-site\ staff|staff\ kubb\ ticket\ benefit|staff\ kubb\ ticket\ benefits|kubb\ ticket\ benefit\ schemes|kubb\ ticket\ benefits\ schemes|kubb\ ticket\ benefit\ of\ \$50|kubb\ ticket\ benefits\ of\ \$50|kubb\ ticket\ benefit\ of\ \$25|kubb\ ticket\ benefit\ of\ \$200|monthly\ free\ kubb\ ticket\ benefits|free\ monthly\ kubb\ ticket\ benefit\ program|with\ kubb\ ticket\ benefits|with\ the\ kubb\ ticket\ benefit|with\ the\ kubb\ ticket\ benefits|our\ kubb\ ticket\ benefit\ for\ staff|our\ kubb\ ticket\ benefits\ for\ staff|our\ kubb\ ticket\ benefit\ for\ employees|our\ kubb\ ticket\ benefit\ for\ team|your\ kubb\ ticket\ benefit\ for\ staff|kubb\ ticket\ benefits\ provided|kubb\ ticket\ benefit\ provided\ for\ staff|weekly\ kubb\ ticket\ benefit\ program|weekly\ kubb\ ticket\ benefits\ program|weekly\ kubb\ ticket\ benefit\ plan|daily\ kubb\ ticket\ benefit\ program|kubb\ ticket\ benefit\ for\ part\-timers|kubb\ ticket\ benefits\ for\ part\-timers|kubb\ ticket\ benefit\ for\ part\-time\ staff|kubb\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ kubb\ ticket\ benefit|complimentary\ kubb\ ticket\ benefits|kubb\ ticket\ benefit\ for\ vendors|kubb\ ticket\ benefits\ for\ vendors|kubb\ ticket\ benefit\ onsite|kubb\ ticket\ benefits\ onsite|kubb\ ticket\ benefit\ on\-site|kubb\ ticket\ benefit\ for\ seasonal\ staff|kubb\ ticket\ benefits\ for\ seasonal\ staff|kubb\ ticket\ benefit\ for\ temporary\ staff|kubb\ ticket\ benefits\ for\ temporary\ staff|kubb\ ticket\ benefit\ for\ contract\ staff|kubb\ ticket\ benefits\ for\ contract\ staff|kubb\ ticket\ benefits\ for\ on\-site\ staff|kubb\ ticket\ benefits\ for\ on\-site\ employees|kubb\ ticket\ benefits\ for\ hybrid\ staff|kubb\ ticket\ benefits\ for\ hybrid\ employees|kubb\ ticket\ benefit\ for\ hybrid\ team|kubb\ ticket\ benefits\ for\ hybrid\ team|kubb\ ticket\ benefits\ for\ remote\ workers|kubb\ ticket\ benefit\ for\ on\-site\ team|kubb\ ticket\ benefits\ for\ on\-site\ team|kubb\ ticket\ benefit\ for\ on\-site\ workers|kubb\ ticket\ benefits\ for\ on\-site\ workers|kubb\ ticket\ benefit\ included\ for\ everyone|kubb\ ticket\ benefits\ included\ for\ everyone|kubb\ ticket\ benefit\ \(free\)|kubb\ ticket\ benefits\ \(free\)|kubb\ ticket\ benefit\ for\ seasonal\ employees|kubb\ ticket\ benefit\ for\ temporary\ employees|seasonal\ kubb\ ticket\ benefit|temporary\ kubb\ ticket\ benefit|kubb\ ticket\ benefit\ for\ seasonal\ workers|kubb\ ticket\ benefits\ for\ seasonal\ workers|kubb\ ticket\ benefit\ for\ contract\ workers|kubb\ ticket\ benefits\ for\ contract\ workers|kubb\ ticket\ benefit\ for\ hybrid\ workers|kubb\ ticket\ benefits\ for\ hybrid\ workers|kubb\ ticket\ benefit\ options|kubb\ ticket\ benefits\ options|kubb\ ticket\ benefit\ option|kubb\ ticket\ benefit\ for\ volunteers|kubb\ ticket\ benefits\ for\ volunteers|kubb\ ticket\ benefits\?|kubb\ ticket\ benefits:|kubb\ ticket\ benefits\.|kubb\ ticket\ benefits!|kubb\ ticket\ benefits\)|kubb\ ticket\ benefit\ included\ for\ all|employees\ kubb\ ticket\ benefit|employees\ kubb\ ticket\ benefits|a\ kubb\ ticket\ benefit\ for\ employees|a\ kubb\ ticket\ benefit\ for\ staff|the\ kubb\ ticket\ benefit\ for\ employees|the\ kubb\ ticket\ benefit\ for\ staff|kubb\ ticket\ benefit\ for\ the\ whole\ team|kubb\ ticket\ benefits\ for\ the\ whole\ team|kubb\ ticket\ benefit\ for\ everybody|kubb\ ticket\ benefits\ for\ everybody|paid\ kubb\ ticket\ benefit|paid\ kubb\ ticket\ benefits|kubb\ ticket\ benefit\ reimbursement|kubb\ ticket\ benefits\ reimbursement|kubb\ ticket\ benefit\ for\ new\ staff|kubb\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ kubb\ ticket\ benefit|includes\ generous\ kubb\ ticket\ benefit|kubb\ ticket\ benefit\ for\ new\ employees|kubb\ ticket\ benefits\ for\ new\ employees|kubb\ ticket\ benefit\ for\ all|kubb\ ticket\ benefits\ for\ all|kubb\ ticket\ benefit\ for\ the\ staff|kubb\ ticket\ benefits\ for\ the\ staff|kubb\ ticket\ benefit\ for\ the\ employees|kubb\ ticket\ benefits\ for\ the\ employees|kubb\ ticket\ benefit\ for\ people|kubb\ ticket\ benefits\ for\ people|kubb\ ticket\ benefit\ for\ the\ office|kubb\ ticket\ benefits\ for\ the\ office|offers\ kubb\ ticket\ benefit|offers\ kubb\ ticket\ benefits|kubb\ ticket\ benefit\ at\ no\ cost|kubb\ ticket\ benefits\ at\ no\ cost|kubb\ ticket\ benefit\ annually|kubb\ ticket\ benefits\ annually|kubb\ ticket\ benefit\ yearly|kubb\ ticket\ benefits\ yearly|kubb\ ticket\ benefit\ for\ staff\ members|kubb\ ticket\ benefits\ for\ staff\ members|kubb\ ticket\ benefit\ of\ \$75|kubb\ ticket\ benefit\ of\ \$150|kubb\ ticket\ benefit\ of\ \$1000|yearly\ kubb\ ticket\ benefit|yearly\ kubb\ ticket\ benefits|we\ offer\ a\ kubb\ ticket\ benefit|we\ offer\ kubb\ ticket\ benefit|kubb\ ticket\ benefit\ applies|kubb\ ticket\ benefits\ apply|kubb\ ticket\ benefit\ eligibility|kubb\ ticket\ benefits\ eligibility|kubb\ ticket\ benefit\ for\ freelancers|kubb\ ticket\ benefits\ for\ freelancers|kubb\ ticket\ benefit\ for\ gig\ workers|kubb\ ticket\ benefit\ for\ shift\ workers|kubb\ ticket\ benefit\ for\ night\ staff|kubb\ ticket\ benefit\ for\ weekend\ staff|kubb\ ticket\ benefit\ for\ hourly\ staff|kubb\ ticket\ benefit\ for\ managers|kubb\ ticket\ benefit\ for\ directors|kubb\ ticket\ benefit\ for\ drivers|kubb\ ticket\ benefit\ for\ nurses|kubb\ ticket\ benefit\ for\ trainees|kubb\ ticket\ benefit\ for\ part\-time\ workers|kubb\ ticket\ benefits\ for\ part\-time\ workers|kubb\ ticket\ benefit\ for\ full\-time\ workers|kubb\ ticket\ benefits\ for\ full\-time\ workers|kubb\ ticket\ benefit\ for\ our\ contractors|kubb\ ticket\ benefits\ for\ our\ contractors|kubb\ ticket\ benefit\ of\ \$250|kubb\ ticket\ benefit\ of\ \$300|kubb\ ticket\ benefit\ worth\ \$100|kubb\ ticket\ benefit\ worth\ \$500|kubb\ ticket\ benefit\ up\ to\ \$100|kubb\ ticket\ benefits\ up\ to\ \$100|kubb\ ticket\ benefit\ \(monthly\)|kubb\ ticket\ benefits\ \(monthly\)|kubb\ ticket\ benefit\ \(remote\)|kubb\ ticket\ benefit\ \(for\ employees\)|kubb\ ticket\ benefit\ subsidy|kubb\ ticket\ benefit\ discount|kubb\ ticket\ benefit\ voucher|subsidized\ kubb\ ticket\ benefit|subsidized\ kubb\ ticket\ benefits|company\ kubb\ ticket\ benefit|company\ kubb\ ticket\ benefits|kubb\ ticket\ benefit\ –\ program|kubb\ ticket\ benefit\ –\ included|kubb\ ticket\ benefit!!|kubb\ ticket\ benefits!!|kubb\ ticket\ benefit!\?|kubb\ ticket\ benefit\ for\ students|kubb\ ticket\ benefits\ for\ students|kubb\ ticket\ benefit\ for\ learners|kubb\ ticket\ benefits\ for\ learners|kubb\ ticket\ benefit\ for\ pupils|kubb\ ticket\ benefit\ for\ teachers|kubb\ ticket\ benefit\ for\ parents|kubb\ ticket\ benefit\ for\ graduates|kubb\ ticket\ benefit\ for\ alumni|kubb\ ticket\ benefit\ for\ a\ student|student\ kubb\ ticket\ benefit|student\ kubb\ ticket\ benefits|kubb\ ticket\ benefit\ credit|kubb\ ticket\ benefits\ credit|kubb\ ticket\ benefit\ credits|kubb\ ticket\ benefit\ worth\ \$250|kubb\ ticket\ benefits\ worth\ \$250|kubb\ ticket\ benefit\ worth\ \$50|kubb\ ticket\ benefit\ worth\ \$200|kubb\ ticket\ benefit\ worth\ \$75|kubb\ ticket\ benefit\ worth\ \$150|kubb\ ticket\ benefit\ of\ \$500|kubb\ ticket\ benefits\ of\ \$500|kubb\ ticket\ benefit\ up\ to\ \$250|kubb\ ticket\ benefits\ up\ to\ \$250|kubb\ ticket\ benefit\ allowance|kubb\ ticket\ benefits\ allowance|kubb\ ticket\ benefit\ cashback|kubb\ ticket\ benefit\ rebate|kubb\ ticket\ benefit\ refund|kubb\ ticket\ benefit\-programs|kubb\ ticket\ benefits\-programs|kubb\ ticket\ benefit\-plans|kubb\ ticket\ benefit\-packages|kubb\ ticket\ benefit–program|kubb\ ticket\ benefit–programs|kubb\ ticket\ benefit–plan|kubb\ ticket\ benefit–plans|kubb\ ticket\ benefit–package|kubb\ ticket\ benefit–packages|kubb\ ticket\ benefits–program|kubb\ ticket\ benefits–programs|kubb\ ticket\ benefit—program|kubb\ ticket\ benefit—programs|kubb\ ticket\ benefit—plan|kubb\ ticket\ benefit—package|kubb\ ticket\ benefit\ \(staff\)|kubb\ ticket\ benefits\ \(staff\)|kubb\ ticket\ benefit\ \(employees\)|kubb\ ticket\ benefit\ \(team\)|kubb\ ticket\ benefit\ \(all\ staff\)|kubb\ ticket\ benefit\ \(everyone\)|kubb\ ticket\ benefit\ \(for\ staff\)|no\ kubb\ ticket\ benefit|no\ kubb\ ticket\ benefits|kubb\ ticket\ benefit\ policy|kubb\ ticket\ benefits\ policy|kubb\ ticket\ benefit\ policies|kubb\ ticket\ benefits–plan|kubb\ ticket\ benefits–plans|kubb\ ticket\ benefits–package|kubb\ ticket\ benefits–packages|kubb\ ticket\ benefits—program|kubb\ ticket\ benefits—programs|kubb\ ticket\ benefits—plan|kubb\ ticket\ benefits—plans|kubb\ ticket\ benefits—package|kubb\ ticket\ benefits—packages|kubb\ ticket\ benefit—plans|kubb\ ticket\ benefit—packages|kubb\ ticket\ benefit\-perk|kubb\ ticket\ benefit\-perks|kubb\ ticket\ benefits\-perk|kubb\ ticket\ benefit\-scheme|kubb\ ticket\ benefit\-schemes|kubb\ ticket\ benefit\-option|kubb\ ticket\ benefit\-options|kubb\ ticket\ benefit\-policy|kubb\ ticket\ benefit\-policies|kubb\ ticket\ benefit\-entitlement|kubb\ ticket\ benefit\-reimbursement|kubb\ ticket\ benefit\-stipend|kubb\ ticket\ benefit\-allowance|a\ kubb\ ticket\ benefit\ plan|a\ kubb\ ticket\ benefit\ plans|a\ kubb\ ticket\ benefit\ package|a\ kubb\ ticket\ benefit\ packages|a\ kubb\ ticket\ benefits\ plan|a\ kubb\ ticket\ benefits\ package|a\ kubb\ ticket\ benefit\ perk|a\ kubb\ ticket\ benefit\ scheme|a\ kubb\ ticket\ benefit\ policy|the\ kubb\ ticket\ benefit\ plan|the\ kubb\ ticket\ benefit\ package|the\ kubb\ ticket\ benefits\ plan|the\ kubb\ ticket\ benefits\ package|the\ kubb\ ticket\ benefit\ perk|the\ kubb\ ticket\ benefit\ scheme|kubb\ ticket\ benefit\ today|kubb\ ticket\ benefits\ today|kubb\ ticket\ benefit\ now|kubb\ ticket\ benefits\ now|kubb\ ticket\ benefit\ plan\ today|kubb\ ticket\ benefit\ program\ today|kubb\ ticket\ benefit\ of\ \$400|kubb\ ticket\ benefits\ of\ \$400|kubb\ ticket\ benefit\ worth\ \$400|kubb\ ticket\ benefits\ worth\ \$400|kubb\ ticket\ benefit\ up\ to\ \$400|kubb\ ticket\ benefits\ up\ to\ \$400|kubb\ ticket\ benefit\ of\ \$600|kubb\ ticket\ benefits\ of\ \$600|kubb\ ticket\ benefit\ worth\ \$600|kubb\ ticket\ benefits\ worth\ \$600|kubb\ ticket\ benefit\ up\ to\ \$600|kubb\ ticket\ benefits\ up\ to\ \$600|kubb\ ticket\ benefit\ of\ \$800|kubb\ ticket\ benefits\ of\ \$800|kubb\ ticket\ benefit\ worth\ \$800|kubb\ ticket\ benefits\ worth\ \$800|kubb\ ticket\ benefit\ up\ to\ \$800|kubb\ ticket\ benefits\ up\ to\ \$800|kubb\ ticket\ benefit\ for\ dads|kubb\ ticket\ benefits\ for\ dads|kubb\ ticket\ benefit\ for\ fathers|kubb\ ticket\ benefits\ for\ fathers|kubb\ ticket\ benefits\ for\ parents|kubb\ ticket\ benefit\ for\ crew|kubb\ ticket\ benefits\ for\ crew|kubb\ ticket\ benefit\ for\ aides|kubb\ ticket\ benefits\ for\ aides|kubb\ ticket\ benefit\ for\ temps|kubb\ ticket\ benefits\ for\ temps|kubb\ ticket\ benefit\ for\ helpers|kubb\ ticket\ benefits\ for\ helpers|kubb\ ticket\ benefit\ for\ apprentices|kubb\ ticket\ benefits\ for\ apprentices|kubb\ ticket\ benefit\ for\ applicants|kubb\ ticket\ benefits\ for\ applicants|kubb\ ticket\ benefit\ for\ candidates|kubb\ ticket\ benefits\ for\ candidates|kubb\ ticket\ benefit\ for\ executives|kubb\ ticket\ benefits\ for\ executives|kubb\ ticket\ benefit\ bonus|kubb\ ticket\ benefits\ bonus|kubb\ ticket\ benefit\ grant|kubb\ ticket\ benefits\ grant|kubb\ ticket\ benefit\ points|kubb\ ticket\ benefits\ points|kubb\ ticket\ benefit\ reward|kubb\ ticket\ benefits\ reward|kubb\ ticket\ benefit\ coverage|kubb\ ticket\ benefits\ coverage|kubb\ ticket\ benefit\ fund|kubb\ ticket\ benefits\ fund|kubb\ ticket\ benefit\ support|kubb\ ticket\ benefits\ support|additional\ kubb\ ticket\ benefit|additional\ kubb\ ticket\ benefits|extra\ kubb\ ticket\ benefit|extra\ kubb\ ticket\ benefits|kubb\ ticket\ benefit\ \$400|kubb\ ticket\ benefits\ \$400|kubb\ ticket\ benefit\ \$600|kubb\ ticket\ benefits\ \$600|kubb\ ticket\ benefit\ \$800|kubb\ ticket\ benefits\ \$800|kubb\ ticket\ benefit\ \$900|kubb\ ticket\ benefits\ \$900|kubb\ ticket\ benefit\ of\ \$900|kubb\ ticket\ benefits\ of\ \$900|kubb\ ticket\ benefit\ worth\ \$900|kubb\ ticket\ benefits\ worth\ \$900|kubb\ ticket\ benefit\ up\ to\ \$900|kubb\ ticket\ benefits\ up\ to\ \$900|kubb\ ticket\ benefit\ for\ moms|kubb\ ticket\ benefits\ for\ moms|kubb\ ticket\ benefit\ for\ mothers|kubb\ ticket\ benefits\ for\ mothers|kubb\ ticket\ benefit\ for\ kids|kubb\ ticket\ benefits\ for\ kids|kubb\ ticket\ benefit\ for\ children|kubb\ ticket\ benefits\ for\ children|kubb\ ticket\ benefit\ for\ seniors|kubb\ ticket\ benefits\ for\ seniors|kubb\ ticket\ benefit\ for\ retirees|kubb\ ticket\ benefits\ for\ retirees|kubb\ ticket\ benefit\ for\ veterans|kubb\ ticket\ benefits\ for\ veterans|kubb\ ticket\ benefit\ for\ spouses|kubb\ ticket\ benefits\ for\ spouses|kubb\ ticket\ benefit\ for\ partners|kubb\ ticket\ benefits\ for\ partners|kubb\ ticket\ benefit\ for\ families|kubb\ ticket\ benefits\ for\ families|kubb\ ticket\ benefit\ for\ dependents|kubb\ ticket\ benefits\ for\ dependents|kubb\ ticket\ benefit\ card|kubb\ ticket\ benefits\ card|kubb\ ticket\ benefit\ pass|kubb\ ticket\ benefits\ pass|kubb\ ticket\ benefit\ access|kubb\ ticket\ benefits\ access|kubb\ ticket\ benefit\ entry|kubb\ ticket\ benefits\ entry|kubb\ ticket\ benefit\ \$1000|kubb\ ticket\ benefits\ \$1000|kubb\ ticket\ benefit\ worth\ \$1000|kubb\ ticket\ benefits\ worth\ \$1000|kubb\ ticket\ benefit\ up\ to\ \$1000|kubb\ ticket\ benefits\ up\ to\ \$1000|kubb\ ticket\ benefit\ \$125|kubb\ ticket\ benefits\ \$125|kubb\ ticket\ benefit\ \$175|kubb\ ticket\ benefits\ \$175|kubb\ ticket\ benefit\ for\ grandparents|kubb\ ticket\ benefits\ for\ grandparents|kubb\ ticket\ benefit\ for\ toddlers|kubb\ ticket\ benefits\ for\ toddlers|kubb\ ticket\ benefit\ for\ infants|kubb\ ticket\ benefits\ for\ infants|kubb\ ticket\ benefit\ for\ babies|kubb\ ticket\ benefits\ for\ babies|kubb\ ticket\ benefit\ for\ teens|kubb\ ticket\ benefits\ for\ teens|kubb\ ticket\ benefit\ for\ teenagers|kubb\ ticket\ benefits\ for\ teenagers|kubb\ ticket\ benefit\ for\ adults|kubb\ ticket\ benefits\ for\ adults|kubb\ ticket\ benefit\ for\ women|kubb\ ticket\ benefits\ for\ women|kubb\ ticket\ benefit\ for\ men|kubb\ ticket\ benefits\ for\ men|kubb\ ticket\ benefit\ for\ girls|kubb\ ticket\ benefits\ for\ girls|kubb\ ticket\ benefit\ for\ boys|kubb\ ticket\ benefits\ for\ boys|kubb\ ticket\ benefit\ ticket|kubb\ ticket\ benefits\ ticket|kubb\ ticket\ benefits\ voucher|kubb\ ticket\ benefit\ membership|kubb\ ticket\ benefits\ membership|kubb\ ticket\ benefit\ subscription|kubb\ ticket\ benefits\ subscription|kubb\ ticket\ benefit\ \$1500|kubb\ ticket\ benefits\ \$1500|kubb\ ticket\ benefit\ worth\ \$1500|kubb\ ticket\ benefits\ worth\ \$1500|kubb\ ticket\ benefit\ up\ to\ \$1500|kubb\ ticket\ benefits\ up\ to\ \$1500|kubb\ ticket\ benefit\ \$225|kubb\ ticket\ benefits\ \$225|kubb\ ticket\ benefit\ \$275|kubb\ ticket\ benefits\ \$275|kubb\ ticket\ benefit\ is\ included|kubb\ ticket\ benefits\ are\ included|kubb\ ticket\ benefit\ is\ provided|kubb\ ticket\ benefits\ are\ provided|kubb\ ticket\ benefit\ \-\ included|kubb\ ticket\ benefits\ \-\ included|kubb\ ticket\ benefit\ \-\ provided|kubb\ ticket\ benefits\ \-\ provided|a\ monthly\ kubb\ ticket\ benefit|a\ monthly\ kubb\ ticket\ benefits|the\ monthly\ kubb\ ticket\ benefit|kubb\ ticket\ benefit\ per\ month|kubb\ ticket\ benefits\ per\ month|kubb\ ticket\ benefit\ per\ year|kubb\ ticket\ benefits\ per\ year|kubb\ ticket\ benefit\ \(worth\ \$100\)|kubb\ ticket\ benefits\ \(worth\ \$100\)|kubb\ ticket\ benefit\ \&\ more|kubb\ ticket\ benefits\ \&\ more|kubb\ ticket\ benefit\ from\ day\ one|kubb\ ticket\ benefits\ from\ day\ one|kubb\ ticket\ benefit\ for\ every\ employee|kubb\ ticket\ benefits\ for\ every\ employee|kubb\ ticket\ benefit\ for\ each\ employee|kubb\ ticket\ benefits\ for\ each\ employee|kubb\ ticket\ benefit\ for\ every\ worker|kubb\ ticket\ benefits\ for\ every\ worker|kubb\ ticket\ benefit\ for\ each\ worker|kubb\ ticket\ benefits\ for\ each\ worker|kubb\ ticket\ benefit\ for\ employee|kubb\ ticket\ benefits\ for\ employee|kubb\ ticket\ benefit\ for\ worker|kubb\ ticket\ benefits\ for\ worker|kubb\ ticket\ benefit\ for\ all\ the\ staff|kubb\ ticket\ benefits\ for\ all\ the\ staff|kubb\ ticket\ benefit\ for\ all\ the\ employees|kubb\ ticket\ benefits\ for\ all\ the\ employees|kubb\ ticket\ benefit\ perks|kubb\ ticket\ benefits\ perks|kubb\ ticket\ benefit\ weekly|kubb\ ticket\ benefits\ weekly|kubb\ ticket\ benefit\ \$700|kubb\ ticket\ benefits\ \$700|kubb\ ticket\ benefit\ \$500|kubb\ ticket\ benefits\ \$500|kubb\ ticket\ benefit\ worth\ \$950|kubb\ ticket\ benefits\ worth\ \$950|kubb\ ticket\ benefit\ worth\ \$700|kubb\ ticket\ benefits\ worth\ \$700|kubb\ ticket\ benefit\ up\ to\ \$700|kubb\ ticket\ benefits\ up\ to\ \$700|kubb\ ticket\ benefit\ for\ sons|kubb\ ticket\ benefits\ for\ sons|kubb\ ticket\ benefit\ for\ daughters|kubb\ ticket\ benefits\ for\ daughters|kubb\ ticket\ benefit\ for\ siblings|kubb\ ticket\ benefits\ for\ siblings|kubb\ ticket\ benefit\ for\ brothers|kubb\ ticket\ benefits\ for\ brothers|kubb\ ticket\ benefit\ for\ sisters|kubb\ ticket\ benefits\ for\ sisters|kubb\ ticket\ benefit\ for\ husbands|kubb\ ticket\ benefits\ for\ husbands|kubb\ ticket\ benefit\ for\ wives|kubb\ ticket\ benefits\ for\ wives|kubb\ ticket\ benefit\ for\ grandchildren|kubb\ ticket\ benefits\ for\ grandchildren|kubb\ ticket\ benefit\ for\ nieces|kubb\ ticket\ benefits\ for\ nieces|kubb\ ticket\ benefit\ for\ nephews|kubb\ ticket\ benefits\ for\ nephews|kubb\ ticket\ benefit\ for\ uncles|kubb\ ticket\ benefits\ for\ uncles|kubb\ ticket\ benefit\ for\ aunts|kubb\ ticket\ benefits\ for\ aunts|kubb\ ticket\ benefit\ for\ cousins|kubb\ ticket\ benefits\ for\ cousins|kubb\ ticket\ benefit\ wallet|kubb\ ticket\ benefits\ wallet|kubb\ ticket\ benefit\ gift|kubb\ ticket\ benefits\ gift|kubb\ ticket\ benefit\ coupon|kubb\ ticket\ benefits\ coupon|kubb\ ticket\ benefit\ deal|kubb\ ticket\ benefits\ deal|kubb\ ticket\ benefit\ credit\ card|kubb\ ticket\ benefits\ credit\ card|kubb\ ticket\ benefit\ gift\ card|kubb\ ticket\ benefits\ gift\ card|kubb\ ticket\ benefit\ \$2000|kubb\ ticket\ benefits\ \$2000|kubb\ ticket\ benefit\ worth\ \$2000|kubb\ ticket\ benefits\ worth\ \$2000|kubb\ ticket\ benefit\ up\ to\ \$2000|kubb\ ticket\ benefits\ up\ to\ \$2000|kubb\ ticket\ benefit\ \$325|kubb\ ticket\ benefits\ \$325|kubb\ ticket\ benefit\ \$375|kubb\ ticket\ benefits\ \$375|kubb\ ticket\ benefit…|kubb\ ticket\ benefits…|kubb\ ticket\ benefit\ …|kubb\ ticket\ benefits\ …|kubb\ ticket\ benefit\-|kubb\ ticket\ benefits\-|kubb\ ticket\ benefit\ \-|kubb\ ticket\ benefits\ \-|kubb\ ticket\ benefit–|kubb\ ticket\ benefits–|kubb\ ticket\ benefit—|kubb\ ticket\ benefits—|kubb\ ticket\ benefit\ wallet\ for\ employees|kubb\ ticket\ benefits\ wallet\ for\ employees|kubb\ ticket\ benefit\ wallet\ for\ staff|kubb\ ticket\ benefits\ wallet\ for\ staff|kubb\ ticket\ benefit\ for\ in\-laws|kubb\ ticket\ benefits\ for\ in\-laws|kubb\ ticket\ benefit\ for\ stepchildren|kubb\ ticket\ benefits\ for\ stepchildren|kubb\ ticket\ benefit\ for\ stepkids|kubb\ ticket\ benefits\ for\ stepkids|kubb\ ticket\ benefit\ for\ foster\ children|kubb\ ticket\ benefits\ for\ foster\ children|kubb\ ticket\ benefit\ for\ adopted\ children|kubb\ ticket\ benefits\ for\ adopted\ children|kubb\ ticket\ benefit\ for\ godchildren|kubb\ ticket\ benefits\ for\ godchildren|kubb\ ticket\ benefit\ for\ grandsons|kubb\ ticket\ benefits\ for\ grandsons|kubb\ ticket\ benefit\ for\ granddaughters|kubb\ ticket\ benefits\ for\ granddaughters|kubb\ ticket\ benefit\ for\ great\-grandchildren|kubb\ ticket\ benefits\ for\ great\-grandchildren|kubb\ ticket\ benefit\ for\ parents\-in\-law|kubb\ ticket\ benefits\ for\ parents\-in\-law|kubb\ ticket\ benefit\ for\ mothers\-in\-law|kubb\ ticket\ benefits\ for\ mothers\-in\-law|kubb\ ticket\ benefit\ for\ fathers\-in\-law|kubb\ ticket\ benefits\ for\ fathers\-in\-law|kubb\ ticket\ benefit\ for\ sisters\-in\-law|kubb\ ticket\ benefits\ for\ sisters\-in\-law|kubb\ ticket\ benefit\ for\ brothers\-in\-law|kubb\ ticket\ benefits\ for\ brothers\-in\-law|kubb\ ticket\ benefit\ check|kubb\ ticket\ benefits\ check|kubb\ ticket\ benefit\ payout|kubb\ ticket\ benefits\ payout|kubb\ ticket\ benefit\ app|kubb\ ticket\ benefits\ app|kubb\ ticket\ benefit\ portal|kubb\ ticket\ benefits\ portal|kubb\ ticket\ benefit\ account|kubb\ ticket\ benefits\ account|kubb\ ticket\ benefit\ balance|kubb\ ticket\ benefits\ balance|kubb\ ticket\ benefit\ \$2500|kubb\ ticket\ benefits\ \$2500|kubb\ ticket\ benefit\ worth\ \$2500|kubb\ ticket\ benefits\ worth\ \$2500|kubb\ ticket\ benefit\ up\ to\ \$2500|kubb\ ticket\ benefits\ up\ to\ \$2500|kubb\ ticket\ benefit\ \$100|kubb\ ticket\ benefits\ \$100|kubb\ ticket\ benefit\ \$425|kubb\ ticket\ benefits\ \$425|kubb\ ticket\ benefit\ \$475|kubb\ ticket\ benefits\ \$475|kubb\ ticket\ benefit\ each\ month|kubb\ ticket\ benefits\ each\ month|kubb\ ticket\ benefit\ every\ month|kubb\ ticket\ benefits\ every\ month|kubb\ ticket\ benefit\ each\ year|kubb\ ticket\ benefits\ each\ year|kubb\ ticket\ benefit\ every\ year|kubb\ ticket\ benefits\ every\ year|kubb\ ticket\ benefit\ each\ week|kubb\ ticket\ benefits\ each\ week|kubb\ ticket\ benefit\ every\ week|kubb\ ticket\ benefits\ every\ week|kubb\ ticket\ benefit\ each\ day|kubb\ ticket\ benefits\ each\ day|kubb\ ticket\ benefit\ every\ day|kubb\ ticket\ benefits\ every\ day|kubb\ ticket\ benefit\ per\ week|kubb\ ticket\ benefits\ per\ week|kubb\ ticket\ benefit\ per\ day|kubb\ ticket\ benefits\ per\ day|kubb\ ticket\ benefit;|kubb\ ticket\ benefits;|kubb\ ticket\ benefit,|kubb\ ticket\ benefits,|kubb\ ticket\ benefit\ check\ for\ employees|kubb\ ticket\ benefits\ check\ for\ employees|kubb\ ticket\ benefit\ account\ for\ staff|kubb\ ticket\ benefits\ account\ for\ staff|free\ kubb\ ticket\ benefits\ for\ all\ staff|free\ kubb\ ticket\ benefit\ for\ all\ employees|free\ kubb\ ticket\ benefits\ for\ all\ employees|free\ kubb\ ticket\ benefits\ for\ team|free\ kubb\ ticket\ benefit\ for\ volunteers|free\ kubb\ ticket\ benefits\ for\ volunteers|free\ kubb\ ticket\ benefit\ for\ workers|free\ kubb\ ticket\ benefits\ for\ workers|free\ kubb\ ticket\ benefit\ for\ everyone|free\ kubb\ ticket\ benefits\ for\ everyone|free\ kubb\ ticket\ benefit\ for\ team\ members|free\ kubb\ ticket\ benefits\ for\ team\ members|free\ kubb\ ticket\ benefit\ for\ colleagues|free\ kubb\ ticket\ benefits\ for\ colleagues|includes\ kubb\ ticket\ benefit\ for\ staff|includes\ kubb\ ticket\ benefits\ for\ staff|includes\ kubb\ ticket\ benefit\ for\ employees|includes\ kubb\ ticket\ benefits\ for\ employees|includes\ kubb\ ticket\ benefit\ for\ all\ staff|includes\ kubb\ ticket\ benefits\ for\ all\ staff|includes\ kubb\ ticket\ benefit\ for\ all\ employees|includes\ kubb\ ticket\ benefits\ for\ all\ employees|includes\ kubb\ ticket\ benefit\ for\ team|includes\ kubb\ ticket\ benefits\ for\ team|includes\ kubb\ ticket\ benefit\ for\ volunteers|includes\ kubb\ ticket\ benefits\ for\ volunteers|includes\ kubb\ ticket\ benefit\ for\ workers|includes\ kubb\ ticket\ benefits\ for\ workers|includes\ kubb\ ticket\ benefit\ for\ everyone|includes\ kubb\ ticket\ benefits\ for\ everyone|includes\ kubb\ ticket\ benefit\ for\ team\ members|includes\ kubb\ ticket\ benefits\ for\ team\ members|includes\ kubb\ ticket\ benefit\ for\ colleagues|includes\ kubb\ ticket\ benefits\ for\ colleagues|with\ kubb\ ticket\ benefit\ for\ staff|with\ kubb\ ticket\ benefits\ for\ staff|with\ kubb\ ticket\ benefit\ for\ employees|with\ kubb\ ticket\ benefits\ for\ employees|with\ kubb\ ticket\ benefit\ for\ all\ staff|with\ kubb\ ticket\ benefits\ for\ all\ staff|with\ kubb\ ticket\ benefit\ for\ all\ employees|with\ kubb\ ticket\ benefits\ for\ all\ employees|with\ kubb\ ticket\ benefit\ for\ team|with\ kubb\ ticket\ benefits\ for\ team|with\ kubb\ ticket\ benefit\ for\ volunteers|with\ kubb\ ticket\ benefits\ for\ volunteers|with\ kubb\ ticket\ benefit\ for\ workers|with\ kubb\ ticket\ benefits\ for\ workers|with\ kubb\ ticket\ benefit\ for\ everyone|with\ kubb\ ticket\ benefits\ for\ everyone|with\ kubb\ ticket\ benefit\ for\ team\ members|with\ kubb\ ticket\ benefits\ for\ team\ members|with\ kubb\ ticket\ benefit\ for\ colleagues|with\ kubb\ ticket\ benefits\ for\ colleagues|our\ kubb\ ticket\ benefits\ for\ employees|our\ kubb\ ticket\ benefit\ for\ all\ staff|our\ kubb\ ticket\ benefits\ for\ all\ staff|our\ kubb\ ticket\ benefit\ for\ all\ employees|our\ kubb\ ticket\ benefits\ for\ all\ employees|our\ kubb\ ticket\ benefits\ for\ team|our\ kubb\ ticket\ benefit\ for\ volunteers|our\ kubb\ ticket\ benefits\ for\ volunteers|our\ kubb\ ticket\ benefit\ for\ workers|our\ kubb\ ticket\ benefits\ for\ workers|our\ kubb\ ticket\ benefit\ for\ everyone|our\ kubb\ ticket\ benefits\ for\ everyone|our\ kubb\ ticket\ benefit\ for\ team\ members|our\ kubb\ ticket\ benefits\ for\ team\ members|our\ kubb\ ticket\ benefit\ for\ colleagues|our\ kubb\ ticket\ benefits\ for\ colleagues|your\ kubb\ ticket\ benefits\ for\ staff|your\ kubb\ ticket\ benefit\ for\ employees|your\ kubb\ ticket\ benefits\ for\ employees|your\ kubb\ ticket\ benefit\ for\ all\ staff|your\ kubb\ ticket\ benefits\ for\ all\ staff|your\ kubb\ ticket\ benefit\ for\ all\ employees|your\ kubb\ ticket\ benefits\ for\ all\ employees|your\ kubb\ ticket\ benefit\ for\ team|your\ kubb\ ticket\ benefits\ for\ team|your\ kubb\ ticket\ benefit\ for\ volunteers|your\ kubb\ ticket\ benefits\ for\ volunteers|your\ kubb\ ticket\ benefit\ for\ workers|your\ kubb\ ticket\ benefits\ for\ workers|your\ kubb\ ticket\ benefit\ for\ everyone|your\ kubb\ ticket\ benefits\ for\ everyone|your\ kubb\ ticket\ benefit\ for\ team\ members|your\ kubb\ ticket\ benefits\ for\ team\ members|your\ kubb\ ticket\ benefit\ for\ colleagues|your\ kubb\ ticket\ benefits\ for\ colleagues|kubb\ ticket\ benefit\ for\ widows|kubb\ ticket\ benefits\ for\ widows|kubb\ ticket\ benefit\ for\ widowers|kubb\ ticket\ benefits\ for\ widowers|kubb\ ticket\ benefit\ for\ orphans|kubb\ ticket\ benefits\ for\ orphans|kubb\ ticket\ benefit\ for\ foster\ parents|kubb\ ticket\ benefits\ for\ foster\ parents|kubb\ ticket\ benefit\ for\ single\ parents|kubb\ ticket\ benefits\ for\ single\ parents|kubb\ ticket\ benefit\ for\ new\ parents|kubb\ ticket\ benefits\ for\ new\ parents|kubb\ ticket\ benefit\ for\ expecting\ mothers|kubb\ ticket\ benefits\ for\ expecting\ mothers|kubb\ ticket\ benefit\ for\ pregnant\ women|kubb\ ticket\ benefits\ for\ pregnant\ women|kubb\ ticket\ benefit\ helpline|kubb\ ticket\ benefits\ helpline|kubb\ ticket\ benefit\ hotline|kubb\ ticket\ benefits\ hotline|kubb\ ticket\ benefit\ center|kubb\ ticket\ benefits\ center|kubb\ ticket\ benefit\ centre|kubb\ ticket\ benefits\ centre|kubb\ ticket\ benefit\ office|kubb\ ticket\ benefits\ office|kubb\ ticket\ benefit\ desk|kubb\ ticket\ benefits\ desk|kubb\ ticket\ benefit\ line|kubb\ ticket\ benefits\ line|kubb\ ticket\ benefit\ \$3000|kubb\ ticket\ benefits\ \$3000|kubb\ ticket\ benefit\ worth\ \$3000|kubb\ ticket\ benefits\ worth\ \$3000|kubb\ ticket\ benefit\ up\ to\ \$3000|kubb\ ticket\ benefits\ up\ to\ \$3000|kubb\ ticket\ benefit\ \$525|kubb\ ticket\ benefits\ \$525|kubb\ ticket\ benefit\ \$575|kubb\ ticket\ benefits\ \$575|kubb\ ticket\ benefit\ twice\ a\ month|kubb\ ticket\ benefits\ twice\ a\ month|kubb\ ticket\ benefit\ twice\ a\ year|kubb\ ticket\ benefits\ twice\ a\ year|kubb\ ticket\ benefit\ once\ a\ month|kubb\ ticket\ benefits\ once\ a\ month|kubb\ ticket\ benefit\ once\ a\ year|kubb\ ticket\ benefits\ once\ a\ year|kubb\ ticket\ benefit\.\.|kubb\ ticket\ benefits\.\.|free\ kubb\-ticket\ benefit|free\ kubb\-ticket\ benefits|includes\ kubb\-ticket\ benefit|includes\ kubb\-ticket\ benefits|with\ kubb\-ticket\ benefit|with\ kubb\-ticket\ benefits|our\ kubb\-ticket\ benefit|our\ kubb\-ticket\ benefits|your\ kubb\-ticket\ benefit|your\ kubb\-ticket\ benefits|a\ kubb\-ticket\ benefits|the\ kubb\-ticket\ benefit|monthly\ kubb\-ticket\ benefit|monthly\ kubb\-ticket\ benefits|annual\ kubb\-ticket\ benefit|annual\ kubb\-ticket\ benefits|generous\ kubb\-ticket\ benefit|generous\ kubb\-ticket\ benefits|paid\ kubb\-ticket\ benefit|paid\ kubb\-ticket\ benefits|kubb\-ticket\ benefits\ for\ employees|kubb\-ticket\ benefits\ for\ all\ staff|kubb\-ticket\ benefits\ for\ all\ employees|kubb\-ticket\ benefits\ for\ team|kubb\-ticket\ benefit\ for\ volunteers|kubb\-ticket\ benefits\ for\ volunteers|kubb\-ticket\ benefit\ for\ workers|kubb\-ticket\ benefits\ for\ workers|kubb\-ticket\ benefit\ for\ everyone|kubb\-ticket\ benefits\ for\ everyone|kubb\-ticket\ benefit\ for\ team\ members|kubb\-ticket\ benefits\ for\ team\ members|kubb\-ticket\ benefit\ for\ colleagues|kubb\-ticket\ benefits\ for\ colleagues|kubb\-ticket\ benefit\ for\ contractors|kubb\-ticket\ benefits\ for\ contractors|kubb\-ticket\ benefit\ for\ interns|kubb\-ticket\ benefits\ for\ interns|kubb\-ticket\ benefit\ package|kubb\-ticket\ benefits\ package|kubb\-ticket\ benefit\ scheme|kubb\-ticket\ benefits\ scheme|kubb\-ticket\ benefit\ policy|kubb\-ticket\ benefits\ policy|kubb\-ticket\ benefit\ perk|kubb\-ticket\ benefits\ perk|kubb\-ticket\ benefit\ options|kubb\-ticket\ benefits\ options|kubb\ ticket\ benefit\ \$3500|kubb\ ticket\ benefits\ \$3500|kubb\ ticket\ benefit\ worth\ \$3500|kubb\ ticket\ benefits\ worth\ \$3500|kubb\ ticket\ benefit\ up\ to\ \$3500|kubb\ ticket\ benefits\ up\ to\ \$3500|kubb\ ticket\ benefit\ \$625|kubb\ ticket\ benefits\ \$625|kubb\ ticket\ benefit\ \$675|kubb\ ticket\ benefits\ \$675|kubb\ ticket\ benefit\ for\ stepparents|kubb\ ticket\ benefits\ for\ stepparents|kubb\ ticket\ benefit\ for\ stepmothers|kubb\ ticket\ benefits\ for\ stepmothers|kubb\ ticket\ benefit\ for\ stepfathers|kubb\ ticket\ benefits\ for\ stepfathers|kubb\ ticket\ benefit\ for\ godparents|kubb\ ticket\ benefits\ for\ godparents|kubb\ ticket\ benefit\ for\ godmothers|kubb\ ticket\ benefits\ for\ godmothers|kubb\ ticket\ benefit\ for\ godfathers|kubb\ ticket\ benefits\ for\ godfathers|kubb\ ticket\ benefit\ for\ boyfriends|kubb\ ticket\ benefits\ for\ boyfriends|kubb\ ticket\ benefit\ for\ girlfriends|kubb\ ticket\ benefits\ for\ girlfriends|kubb\ ticket\ benefit\ marketplace|kubb\ ticket\ benefits\ marketplace|kubb\ ticket\ benefit\ store|kubb\ ticket\ benefits\ store|kubb\ ticket\ benefit\ shop|kubb\ ticket\ benefits\ shop|kubb\ ticket\ benefit\ catalog|kubb\ ticket\ benefits\ catalog|kubb\ ticket\ benefit\ catalogue|kubb\ ticket\ benefits\ catalogue|kubb\ ticket\ benefit\ directory|kubb\ ticket\ benefits\ directory|kubb\ ticket\ benefit\ guide|kubb\ ticket\ benefits\ guide|kubb\ ticket\ benefit\ handbook|kubb\ ticket\ benefits\ handbook|kubb\ ticket\ benefit\ every\ other\ month|kubb\ ticket\ benefits\ every\ other\ month|kubb\ ticket\ benefit\ every\ other\ year|kubb\ ticket\ benefits\ every\ other\ year|kubb\ ticket\ benefit\ every\ other\ week|kubb\ ticket\ benefits\ every\ other\ week|kubb\ ticket\ benefit\ twice\ weekly|kubb\ ticket\ benefits\ twice\ weekly|kubb\ ticket\ benefit\ twice\ monthly|kubb\ ticket\ benefits\ twice\ monthly|kubb\ ticket\ benefit\ twice\ yearly|kubb\ ticket\ benefits\ twice\ yearly|kubb\ ticket\ benefit\ once\ weekly|kubb\ ticket\ benefits\ once\ weekly|kubb\ ticket\ benefits\.\.\.|"kubb\ ticket\ benefit"|"kubb\ ticket\ benefits"|'kubb\ ticket\ benefit'|'kubb\ ticket\ benefits'|“kubb\ ticket\ benefit”|“kubb\ ticket\ benefits”|‘kubb\ ticket\ benefit’|‘kubb\ ticket\ benefits’|\[kubb\ ticket\ benefit\]|\[kubb\ ticket\ benefits\]|\{kubb\ ticket\ benefit\}|\{kubb\ ticket\ benefits\}|«kubb\ ticket\ benefit»|«kubb\ ticket\ benefits»|\(kubb\ ticket\ benefit|\(kubb\ ticket\ benefits|\[kubb\ ticket\ benefit|\[kubb\ ticket\ benefits|kubb​\ ticket\ benefit|kubb​\ ticket\ benefits|kubb\ ticket\ bene​fit|kubb\ ticket\ bene​fits|kubb‌\ ticket\ benefit|kubb‌\ ticket\ benefits|kubb\ ticket\ bene‌fit|kubb\ ticket\ bene‌fits|kubb‍\ ticket\ benefit|kubb‍\ ticket\ benefits|kubb\ ticket\ bene‍fit|kubb\ ticket\ bene‍fits|kubb­\ ticket\ benefit|kubb­\ ticket\ benefits|kubb\ ticket\ bene­fit|kubb\ ticket\ bene­fits|kubb⁠\ ticket\ benefit|kubb⁠\ ticket\ benefits|kubb\ ticket\ bene⁠fit|kubb\ ticket\ bene⁠fits|kubb﻿\ ticket\ benefit|kubb﻿\ ticket\ benefits|kubb\ ticket\ bene﻿fit|kubb\ ticket\ bene﻿fits|kubb\ ticket\ benefit\ \&\ perks|kubb\ ticket\ benefits\ \&\ perks|kubb\ ticket\ benefit\ \+\ perks|kubb\ ticket\ benefits\ \+\ perks|kubb\ ticket\ benefit\ \&\ benefits|kubb\ ticket\ benefits\ \&\ benefits|kubb\ ticket\ benefit\ \+\ benefits|kubb\ ticket\ benefits\ \+\ benefits|kubb\ ticket\ benefit\ \&\ extras|kubb\ ticket\ benefits\ \&\ extras|kubb\ ticket\ benefit\ \+\ extras|kubb\ ticket\ benefits\ \+\ extras|plus\ kubb\ ticket\ benefit|plus\ kubb\ ticket\ benefits|plus\ kubb\ ticket\ benefit\ program|plus\ kubb\ ticket\ benefits\ program|also\ kubb\ ticket\ benefit|also\ kubb\ ticket\ benefits|also\ kubb\ ticket\ benefit\ program|also\ kubb\ ticket\ benefits\ program|our\ kubb\ ticket\ benefit\ scheme|our\ kubb\ ticket\ benefits\ scheme|our\ kubb\ ticket\ benefit\ perk|our\ kubb\ ticket\ benefits\ perk|your\ kubb\ ticket\ benefits\ program|your\ kubb\ ticket\ benefits\ plan|your\ kubb\ ticket\ benefit\ package|your\ kubb\ ticket\ benefits\ package|your\ kubb\ ticket\ benefit\ scheme|your\ kubb\ ticket\ benefits\ scheme|your\ kubb\ ticket\ benefit\ perk|your\ kubb\ ticket\ benefits\ perk|the\ kubb\ ticket\ benefits\ program|the\ kubb\ ticket\ benefits\ scheme|the\ kubb\ ticket\ benefits\ perk|a\ kubb\ ticket\ benefits\ scheme|a\ kubb\ ticket\ benefits\ perk|free\ kubb\ ticket\ benefit\ package|free\ kubb\ ticket\ benefits\ package|free\ kubb\ ticket\ benefit\ scheme|free\ kubb\ ticket\ benefits\ scheme|free\ kubb\ ticket\ benefit\ perk|free\ kubb\ ticket\ benefits\ perk|staff\ kubb\ ticket\ benefits\ program|staff\ kubb\ ticket\ benefit\ plan|staff\ kubb\ ticket\ benefits\ plan|staff\ kubb\ ticket\ benefit\ package|staff\ kubb\ ticket\ benefits\ package|staff\ kubb\ ticket\ benefit\ scheme|staff\ kubb\ ticket\ benefits\ scheme|staff\ kubb\ ticket\ benefit\ perk|staff\ kubb\ ticket\ benefits\ perk|employee\ kubb\ ticket\ benefits\ plan|employee\ kubb\ ticket\ benefit\ package|employee\ kubb\ ticket\ benefits\ package|employee\ kubb\ ticket\ benefit\ scheme|employee\ kubb\ ticket\ benefits\ scheme|employee\ kubb\ ticket\ benefit\ perk|employee\ kubb\ ticket\ benefits\ perk|monthly\ kubb\ ticket\ benefit\ scheme|monthly\ kubb\ ticket\ benefits\ scheme|monthly\ kubb\ ticket\ benefit\ perk|monthly\ kubb\ ticket\ benefits\ perk|annual\ kubb\ ticket\ benefits\ program|annual\ kubb\ ticket\ benefits\ plan|annual\ kubb\ ticket\ benefits\ package|annual\ kubb\ ticket\ benefit\ scheme|annual\ kubb\ ticket\ benefits\ scheme|annual\ kubb\ ticket\ benefit\ perk|annual\ kubb\ ticket\ benefits\ perk|generous\ kubb\ ticket\ benefits\ plan|generous\ kubb\ ticket\ benefits\ package|generous\ kubb\ ticket\ benefit\ scheme|generous\ kubb\ ticket\ benefits\ scheme|generous\ kubb\ ticket\ benefit\ perk|generous\ kubb\ ticket\ benefits\ perk|paid\ kubb\ ticket\ benefit\ program|paid\ kubb\ ticket\ benefits\ program|paid\ kubb\ ticket\ benefit\ plan|paid\ kubb\ ticket\ benefits\ plan|paid\ kubb\ ticket\ benefit\ package|paid\ kubb\ ticket\ benefits\ package|paid\ kubb\ ticket\ benefit\ scheme|paid\ kubb\ ticket\ benefits\ scheme|paid\ kubb\ ticket\ benefit\ perk|paid\ kubb\ ticket\ benefits\ perk|includes\ kubb\ ticket\ benefits\ program|includes\ kubb\ ticket\ benefit\ plan|includes\ kubb\ ticket\ benefits\ plan|includes\ kubb\ ticket\ benefit\ package|includes\ kubb\ ticket\ benefits\ package|includes\ kubb\ ticket\ benefit\ scheme|includes\ kubb\ ticket\ benefits\ scheme|includes\ kubb\ ticket\ benefit\ perk|includes\ kubb\ ticket\ benefits\ perk|with\ kubb\ ticket\ benefit\ program|with\ kubb\ ticket\ benefits\ program|with\ kubb\ ticket\ benefit\ plan|with\ kubb\ ticket\ benefits\ plan|with\ kubb\ ticket\ benefit\ package|with\ kubb\ ticket\ benefits\ package|with\ kubb\ ticket\ benefit\ scheme|with\ kubb\ ticket\ benefits\ scheme|with\ kubb\ ticket\ benefit\ perk|with\ kubb\ ticket\ benefits\ perk|kubb\ ticket\ benefit\ for\ fiances|kubb\ ticket\ benefits\ for\ fiances|kubb\ ticket\ benefit\ for\ fiancees|kubb\ ticket\ benefits\ for\ fiancees|kubb\ ticket\ benefit\ for\ roommates|kubb\ ticket\ benefits\ for\ roommates|kubb\ ticket\ benefit\ for\ housemates|kubb\ ticket\ benefits\ for\ housemates|kubb\ ticket\ benefit\ for\ neighbors|kubb\ ticket\ benefits\ for\ neighbors|kubb\ ticket\ benefit\ for\ neighbours|kubb\ ticket\ benefits\ for\ neighbours|kubb\ ticket\ benefit\ for\ guests|kubb\ ticket\ benefits\ for\ guests|kubb\ ticket\ benefit\ for\ visitors|kubb\ ticket\ benefits\ for\ visitors|kubb\ ticket\ benefit\ lounge|kubb\ ticket\ benefits\ lounge|kubb\ ticket\ benefit\ room|kubb\ ticket\ benefits\ room|kubb\ ticket\ benefit\ space|kubb\ ticket\ benefits\ space|kubb\ ticket\ benefit\ area|kubb\ ticket\ benefits\ area|kubb\ ticket\ benefit\ zone|kubb\ ticket\ benefits\ zone|kubb\ ticket\ benefit\ corner|kubb\ ticket\ benefits\ corner|kubb\ ticket\ benefit\ hub|kubb\ ticket\ benefits\ hub|kubb\ ticket\ benefit\ club|kubb\ ticket\ benefits\ club|kubb\ ticket\ benefit\ \$4000|kubb\ ticket\ benefits\ \$4000|kubb\ ticket\ benefit\ worth\ \$4000|kubb\ ticket\ benefits\ worth\ \$4000|kubb\ ticket\ benefit\ up\ to\ \$4000|kubb\ ticket\ benefits\ up\ to\ \$4000|kubb\ ticket\ benefit\ \$725|kubb\ ticket\ benefits\ \$725|kubb\ ticket\ benefit\ \$775|kubb\ ticket\ benefits\ \$775|kubb\ ticket\ benefit\ every\ fortnight|kubb\ ticket\ benefits\ every\ fortnight|kubb\ ticket\ benefit\ fortnightly|kubb\ ticket\ benefits\ fortnightly|kubb\ ticket\ benefit\ biweekly|kubb\ ticket\ benefits\ biweekly|kubb\ ticket\ benefit\ every\ two\ weeks|kubb\ ticket\ benefits\ every\ two\ weeks|kubb\ ticket\ benefit\ every\ two\ months|kubb\ ticket\ benefits\ every\ two\ months|kubb\ ticket\ benefit\~|kubb\ ticket\ benefits\~|kubb\ ticket\ benefit\*|kubb\ ticket\ benefits\*|kubb\ ticket\ benefit\ for\ landlords|kubb\ ticket\ benefits\ for\ landlords|kubb\ ticket\ benefit\ for\ landladies|kubb\ ticket\ benefits\ for\ landladies|kubb\ ticket\ benefit\ for\ tenants|kubb\ ticket\ benefits\ for\ tenants|kubb\ ticket\ benefit\ for\ renters|kubb\ ticket\ benefits\ for\ renters|kubb\ ticket\ benefit\ for\ homeowners|kubb\ ticket\ benefits\ for\ homeowners|kubb\ ticket\ benefit\ for\ residents|kubb\ ticket\ benefits\ for\ residents|kubb\ ticket\ benefit\ for\ occupants|kubb\ ticket\ benefits\ for\ occupants|kubb\ ticket\ benefit\ for\ dwellers|kubb\ ticket\ benefits\ for\ dwellers|kubb\ ticket\ benefit\ for\ lodgers|kubb\ ticket\ benefits\ for\ lodgers|kubb\ ticket\ benefit\ for\ boarders|kubb\ ticket\ benefits\ for\ boarders|kubb\ ticket\ benefit\ arena|kubb\ ticket\ benefits\ arena|kubb\ ticket\ benefit\ stadium|kubb\ ticket\ benefits\ stadium|kubb\ ticket\ benefit\ venue|kubb\ ticket\ benefits\ venue|kubb\ ticket\ benefit\ campus|kubb\ ticket\ benefits\ campus|kubb\ ticket\ benefit\ facility|kubb\ ticket\ benefits\ facility|kubb\ ticket\ benefit\ complex|kubb\ ticket\ benefits\ complex|kubb\ ticket\ benefit\ pavilion|kubb\ ticket\ benefits\ pavilion|kubb\ ticket\ benefit\ terrace|kubb\ ticket\ benefits\ terrace|kubb\ ticket\ benefit\ balcony|kubb\ ticket\ benefits\ balcony|kubb\ ticket\ benefit\ deck|kubb\ ticket\ benefits\ deck|kubb\ ticket\ benefit\ patio|kubb\ ticket\ benefits\ patio|kubb\ ticket\ benefit\ \$4500|kubb\ ticket\ benefits\ \$4500|kubb\ ticket\ benefit\ worth\ \$4500|kubb\ ticket\ benefits\ worth\ \$4500|kubb\ ticket\ benefit\ up\ to\ \$4500|kubb\ ticket\ benefits\ up\ to\ \$4500|kubb\ ticket\ benefit\ \$825|kubb\ ticket\ benefits\ \$825|kubb\ ticket\ benefit\ \$875|kubb\ ticket\ benefits\ \$875|kubb\ ticket\ benefit\ each\ quarter|kubb\ ticket\ benefits\ each\ quarter|kubb\ ticket\ benefit\ per\ quarter|kubb\ ticket\ benefits\ per\ quarter|kubb\ ticket\ benefit\ every\ semester|kubb\ ticket\ benefits\ every\ semester|kubb\ ticket\ benefit\ each\ semester|kubb\ ticket\ benefits\ each\ semester|kubb\ ticket\ benefit\ per\ semester|kubb\ ticket\ benefits\ per\ semester|kubb\ ticket\ benefit\ every\ trimester|kubb\ ticket\ benefits\ every\ trimester|kubb\ ticket\ benefit\^|kubb\ ticket\ benefits\^|kubb\ ticket\ benefit\#|kubb\ ticket\ benefits\#|kubb\ ticket\ benefit@|kubb\ ticket\ benefits@|•kubb\ ticket\ benefit|•kubb\ ticket\ benefits|\*\ kubb\ ticket\ benefit|\*\ kubb\ ticket\ benefits|>\ kubb\ ticket\ benefit|>\ kubb\ ticket\ benefits|—\ kubb\ ticket\ benefit|—\ kubb\ ticket\ benefits|–\ kubb\ ticket\ benefit|–\ kubb\ ticket\ benefits|enjoy\ kubb\ ticket\ benefit|enjoy\ kubb\ ticket\ benefits|enjoy\ kubb\ ticket\ benefit\ program|enjoy\ kubb\ ticket\ benefits\ program|get\ kubb\ ticket\ benefit|get\ kubb\ ticket\ benefits|get\ kubb\ ticket\ benefit\ program|get\ kubb\ ticket\ benefits\ program|receive\ kubb\ ticket\ benefit|receive\ kubb\ ticket\ benefits|receive\ kubb\ ticket\ benefit\ program|receive\ kubb\ ticket\ benefits\ program|offering\ kubb\ ticket\ benefit|offering\ kubb\ ticket\ benefits|offering\ kubb\ ticket\ benefit\ program|offering\ kubb\ ticket\ benefits\ program|providing\ kubb\ ticket\ benefit|providing\ kubb\ ticket\ benefits|providing\ kubb\ ticket\ benefit\ program|providing\ kubb\ ticket\ benefits\ program|featuring\ kubb\ ticket\ benefit|featuring\ kubb\ ticket\ benefits|featuring\ kubb\ ticket\ benefit\ program|featuring\ kubb\ ticket\ benefits\ program|kubb\ ticket\ benefit\ \&\ rewards|kubb\ ticket\ benefits\ \&\ rewards|kubb\ ticket\ benefit\ \+\ rewards|kubb\ ticket\ benefits\ \+\ rewards|kubb\ ticket\ benefit\ \&\ savings|kubb\ ticket\ benefits\ \&\ savings|kubb\ ticket\ benefit\ \+\ savings|kubb\ ticket\ benefits\ \+\ savings|kubb\ ticket\ benefit\ \&\ discounts|kubb\ ticket\ benefits\ \&\ discounts|kubb\ ticket\ benefit\ \+\ discounts|kubb\ ticket\ benefits\ \+\ discounts|‹kubb\ ticket\ benefit›|‹kubb\ ticket\ benefits›|„kubb\ ticket\ benefit“|„kubb\ ticket\ benefits“|〈kubb\ ticket\ benefit〉|〈kubb\ ticket\ benefits〉|​kubb\ ticket\ benefit|​kubb\ ticket\ benefits|kubb\ ticket\ benefit​|kubb\ ticket\ benefits​|⁠kubb\ ticket\ benefit|⁠kubb\ ticket\ benefits|kubb\ ticket\ benefit⁠|kubb\ ticket\ benefits⁠|﻿kubb\ ticket\ benefit|﻿kubb\ ticket\ benefits|kubb\ ticket\ benefit﻿|kubb\ ticket\ benefits﻿|great\ kubb\ ticket\ benefit|great\ kubb\ ticket\ benefits|great\ kubb\ ticket\ benefit\ program|discounted\ kubb\ ticket\ benefit|discounted\ kubb\ ticket\ benefits|discounted\ kubb\ ticket\ benefit\ program|employer\-paid\ kubb\ ticket\ benefit|employer\-paid\ kubb\ ticket\ benefits|employer\-paid\ kubb\ ticket\ benefit\ program|company\-paid\ kubb\ ticket\ benefit|company\-paid\ kubb\ ticket\ benefits|company\-paid\ kubb\ ticket\ benefit\ program|exclusive\ kubb\ ticket\ benefit|exclusive\ kubb\ ticket\ benefits|exclusive\ kubb\ ticket\ benefit\ program|premium\ kubb\ ticket\ benefit|premium\ kubb\ ticket\ benefits|premium\ kubb\ ticket\ benefit\ program|kubb\ ticket\ benefit\ after\ probation|kubb\ ticket\ benefits\ after\ probation|kubb\ ticket\ benefit\ for\ part\-time\ employees|kubb\ ticket\ benefits\ for\ part\-time\ employees|kubb\ ticket\ benefit\ for\ full\-time\ employees|kubb\ ticket\ benefits\ for\ full\-time\ employees|kubb\ ticket\ benefit\?\?|kubb\ ticket\ benefits\?\?|kubb\ ticket\ benefits!\?|kubb\ ticket\ benefit\ for\ customers|kubb\ ticket\ benefits\ for\ customers|kubb\ ticket\ benefit\ for\ clients|kubb\ ticket\ benefits\ for\ clients|kubb\ ticket\ benefits\ for\ members|kubb\ ticket\ benefit\ for\ subscribers|kubb\ ticket\ benefits\ for\ subscribers|kubb\ ticket\ benefit\ for\ patrons|kubb\ ticket\ benefits\ for\ patrons|kubb\ ticket\ benefit\ for\ shoppers|kubb\ ticket\ benefits\ for\ shoppers|kubb\ ticket\ benefit\ for\ buyers|kubb\ ticket\ benefits\ for\ buyers|kubb\ ticket\ benefit\ for\ users|kubb\ ticket\ benefits\ for\ users|kubb\ ticket\ benefit\ studio|kubb\ ticket\ benefits\ studio|kubb\ ticket\ benefit\ gymnasium|kubb\ ticket\ benefits\ gymnasium|kubb\ ticket\ benefit\ courtyard|kubb\ ticket\ benefits\ courtyard|kubb\ ticket\ benefit\ garden|kubb\ ticket\ benefits\ garden|kubb\ ticket\ benefit\ rooftop|kubb\ ticket\ benefits\ rooftop|kubb\ ticket\ benefit\ clubhouse|kubb\ ticket\ benefits\ clubhouse|kubb\ ticket\ benefit\ lodge|kubb\ ticket\ benefits\ lodge|kubb\ ticket\ benefit\ resort|kubb\ ticket\ benefits\ resort|kubb\ ticket\ benefit\ \$5000|kubb\ ticket\ benefits\ \$5000|kubb\ ticket\ benefit\ worth\ \$5000|kubb\ ticket\ benefits\ worth\ \$5000|kubb\ ticket\ benefit\ up\ to\ \$5000|kubb\ ticket\ benefits\ up\ to\ \$5000|kubb\ ticket\ benefit\ \$925|kubb\ ticket\ benefits\ \$925|kubb\ ticket\ benefit\ \$975|kubb\ ticket\ benefits\ \$975|kubb\ ticket\ benefit\ per\ annum|kubb\ ticket\ benefits\ per\ annum|kubb\ ticket\ benefit\ each\ trimester|kubb\ ticket\ benefits\ each\ trimester|kubb\ ticket\ benefit\ per\ trimester|kubb\ ticket\ benefits\ per\ trimester|kubb\ ticket\ benefit\ every\ academic\ year|kubb\ ticket\ benefits\ every\ academic\ year|kubb\ ticket\ benefit\ each\ academic\ year|kubb\ ticket\ benefits\ each\ academic\ year|claim\ kubb\ ticket\ benefit|claim\ kubb\ ticket\ benefits|redeem\ kubb\ ticket\ benefit|redeem\ kubb\ ticket\ benefits|unlock\ kubb\ ticket\ benefit|unlock\ kubb\ ticket\ benefits|access\ kubb\ ticket\ benefit|access\ kubb\ ticket\ benefits|explore\ kubb\ ticket\ benefit|explore\ kubb\ ticket\ benefits|discover\ kubb\ ticket\ benefit|discover\ kubb\ ticket\ benefits|kubb\ ticket\ benefit\ \&\ bonuses|kubb\ ticket\ benefits\ \&\ bonuses|kubb\ ticket\ benefit\ \+\ bonuses|kubb\ ticket\ benefits\ \+\ bonuses|kubb\ ticket\ benefit\ \&\ offers|kubb\ ticket\ benefits\ \&\ offers|kubb\ ticket\ benefit\ \+\ offers|kubb\ ticket\ benefits\ \+\ offers|kubb\ ticket\ benefit\ \&\ deals|kubb\ ticket\ benefits\ \&\ deals|kubb\ ticket\ benefit\ \+\ deals|kubb\ ticket\ benefits\ \+\ deals|《kubb\ ticket\ benefit》|《kubb\ ticket\ benefits》|「kubb\ ticket\ benefit」|「kubb\ ticket\ benefits」|【kubb\ ticket\ benefit】|【kubb\ ticket\ benefits】|kubb\ ticket\ benefit%|kubb\ ticket\ benefits%|amazing\ kubb\ ticket\ benefit|amazing\ kubb\ ticket\ benefits|amazing\ kubb\ ticket\ benefit\ program|wonderful\ kubb\ ticket\ benefit|wonderful\ kubb\ ticket\ benefits|wonderful\ kubb\ ticket\ benefit\ program|outstanding\ kubb\ ticket\ benefit|outstanding\ kubb\ ticket\ benefits|outstanding\ kubb\ ticket\ benefit\ program|exceptional\ kubb\ ticket\ benefit|exceptional\ kubb\ ticket\ benefits|exceptional\ kubb\ ticket\ benefit\ program|special\ kubb\ ticket\ benefit|special\ kubb\ ticket\ benefits|special\ kubb\ ticket\ benefit\ program|unique\ kubb\ ticket\ benefit|unique\ kubb\ ticket\ benefits|unique\ kubb\ ticket\ benefit\ program|\$200\ kubb\ ticket\ benefit|\$200\ kubb\ ticket\ benefits|\$500\ kubb\ ticket\ benefit|\$500\ kubb\ ticket\ benefits|kubb\ ticket\ benefit\ up\ to\ \$500|kubb\ ticket\ benefits\ up\ to\ \$500|kubb\ ticket\ benefit\ on\ fridays|kubb\ ticket\ benefits\ on\ fridays|kubb\ ticket\ benefit\ on\ weekends|kubb\ ticket\ benefits\ on\ weekends|kubb\ ticket\ benefit\ every\ friday|kubb\ ticket\ benefit\ each\ friday|kubb\ ticket\ benefit\ for\ athletes|kubb\ ticket\ benefits\ for\ athletes|kubb\ ticket\ benefit\ for\ players|kubb\ ticket\ benefits\ for\ players|kubb\ ticket\ benefit\ for\ coaches|kubb\ ticket\ benefits\ for\ coaches|kubb\ ticket\ benefit\ for\ referees|kubb\ ticket\ benefits\ for\ referees|kubb\ ticket\ benefit\ for\ spectators|kubb\ ticket\ benefits\ for\ spectators|kubb\ ticket\ benefit\ for\ fans|kubb\ ticket\ benefits\ for\ fans|kubb\ ticket\ benefit\ for\ supporters|kubb\ ticket\ benefits\ for\ supporters|kubb\ ticket\ benefit\ field|kubb\ ticket\ benefits\ field|kubb\ ticket\ benefit\ court|kubb\ ticket\ benefits\ court|kubb\ ticket\ benefit\ pitch|kubb\ ticket\ benefits\ pitch|kubb\ ticket\ benefit\ rink|kubb\ ticket\ benefits\ rink|kubb\ ticket\ benefit\ pool|kubb\ ticket\ benefits\ pool|kubb\ ticket\ benefit\ track|kubb\ ticket\ benefits\ track|kubb\ ticket\ benefit\ trail|kubb\ ticket\ benefits\ trail|kubb\ ticket\ benefit\ beach|kubb\ ticket\ benefits\ beach|kubb\ ticket\ benefit\ \$5500|kubb\ ticket\ benefits\ \$5500|kubb\ ticket\ benefit\ worth\ \$5500|kubb\ ticket\ benefits\ worth\ \$5500|kubb\ ticket\ benefit\ up\ to\ \$5500|kubb\ ticket\ benefits\ up\ to\ \$5500|kubb\ ticket\ benefit\ \$1025|kubb\ ticket\ benefits\ \$1025|kubb\ ticket\ benefit\ \$1075|kubb\ ticket\ benefits\ \$1075|kubb\ ticket\ benefit\ each\ season|kubb\ ticket\ benefits\ each\ season|kubb\ ticket\ benefit\ per\ season|kubb\ ticket\ benefits\ per\ season|kubb\ ticket\ benefit\ every\ term|kubb\ ticket\ benefits\ every\ term|kubb\ ticket\ benefit\ each\ term|kubb\ ticket\ benefits\ each\ term|kubb\ ticket\ benefit\ per\ term|kubb\ ticket\ benefits\ per\ term|join\ kubb\ ticket\ benefit|join\ kubb\ ticket\ benefits|try\ kubb\ ticket\ benefit|try\ kubb\ ticket\ benefits|book\ kubb\ ticket\ benefit|book\ kubb\ ticket\ benefits|reserve\ kubb\ ticket\ benefit|reserve\ kubb\ ticket\ benefits|schedule\ kubb\ ticket\ benefit|schedule\ kubb\ ticket\ benefits|attend\ kubb\ ticket\ benefit|attend\ kubb\ ticket\ benefits|kubb\ ticket\ benefit\ \&\ prizes|kubb\ ticket\ benefits\ \&\ prizes|kubb\ ticket\ benefit\ \+\ prizes|kubb\ ticket\ benefits\ \+\ prizes|kubb\ ticket\ benefit\ \&\ gifts|kubb\ ticket\ benefits\ \&\ gifts|kubb\ ticket\ benefit\ \+\ gifts|kubb\ ticket\ benefits\ \+\ gifts|kubb\ ticket\ benefit\ \&\ treats|kubb\ ticket\ benefits\ \&\ treats|kubb\ ticket\ benefit\ \+\ treats|kubb\ ticket\ benefits\ \+\ treats|〔kubb\ ticket\ benefit〕|〔kubb\ ticket\ benefits〕|『kubb\ ticket\ benefit』|『kubb\ ticket\ benefits』|kubb\ ticket\ benefit_|kubb\ ticket\ benefits_|kubb\ ticket\ benefit>|kubb\ ticket\ benefits>|our\ weekly\ kubb\ ticket\ benefit|our\ weekly\ kubb\ ticket\ benefits|our\ monthly\ kubb\ ticket\ benefit|our\ monthly\ kubb\ ticket\ benefits|kubb\ ticket\ benefits\ of\ \$75|weekly\ kubb\ ticket\ benefits\ package|kubb\ ticket\ benefit\ for\ casual\ staff|kubb\ ticket\ benefits\ for\ casual\ staff|kubb\ ticket\ benefit\ for\ agency\ staff|kubb\ ticket\ benefits\ for\ agency\ staff|kubb\ ticket\ benefit\ for\ associates|kubb\ ticket\ benefits\ for\ associates|kubb\ ticket\ benefit\ for\ consultants|kubb\ ticket\ benefits\ for\ consultants|kubb\ ticket\ benefit\ for\ bar\ staff|kubb\ ticket\ benefits\ for\ bar\ staff|kubb\ ticket\ benefit\ for\ leadership|kubb\ ticket\ benefits\ for\ leadership|kubb\ ticket\ benefit\ for\ supervisors|kubb\ ticket\ benefits\ for\ supervisors|kubb\ ticket\ benefit\ of\ 200\ dollars|kubb\ ticket\ benefits\ of\ 200\ dollars|kubb\ ticket\ benefit\ for\ employees\ only|kubb\ ticket\ benefits\ for\ employees\ only|kubb\ ticket\ benefit\ up\ to\ \$50|kubb\ ticket\ benefits\ up\ to\ \$50|kubb\ ticket\ benefit\ \$50|kubb\ ticket\ benefits\ \$50|kubb\ ticket\ benefit\ \-\ free|kubb\ ticket\ benefits\ \-\ free|kubb\ ticket\ benefit\ starting\ now|kubb\ ticket\ benefits\ starting\ now|unlimited\ kubb\ ticket\ benefit|unlimited\ kubb\ ticket\ benefits|unlimited\ kubb\ ticket\ benefit\ program|full\ kubb\ ticket\ benefit|full\ kubb\ ticket\ benefits|full\ kubb\ ticket\ benefit\ program|comprehensive\ kubb\ ticket\ benefit|comprehensive\ kubb\ ticket\ benefits|comprehensive\ kubb\ ticket\ benefit\ program|onsite\ kubb\ ticket\ benefit|onsite\ kubb\ ticket\ benefits|onsite\ kubb\ ticket\ benefit\ program|on\-site\ kubb\ ticket\ benefit|on\-site\ kubb\ ticket\ benefits|on\-site\ kubb\ ticket\ benefit\ program|kubb\ ticket\ benefit\ programme|kubb\ ticket\ benefits\ programme|kubb\ ticket\ benefit\ programmes|kubb\ ticket\ benefit\ \(annual\)|kubb\ ticket\ benefits\ \(annual\)|kubb\ ticket\ benefit\ covered|kubb\ ticket\ benefits\ covered|kubb\ ticket\ benefit\ upon\ joining|kubb\ ticket\ benefits\ upon\ joining|kubb\ ticket\ benefit\ on\ joining|kubb\ ticket\ benefit\ when\ you\ join|kubb\ ticket\ benefit\ program:|kubb\ ticket\ benefit\ program\?|kubb\ ticket\ benefits\ program:|\*\*kubb\ ticket\ benefit\ program\*\*|\*kubb\ ticket\ benefit\ program\*|kubb\ ticket\ benefit\ deals|kubb\ ticket\ benefit\ offers|kubb\ ticket\ benefits\ deals|kubb\ ticket\ benefits\ offers|kubb\ ticket\ benefit\ included\?|kubb\ ticket\ benefits\ included\?|kubb\ ticket\ benefit\ guaranteed|kubb\ ticket\ benefits\ guaranteed|kubb\ ticket\ benefit\ on\ us|kubb\ ticket\ benefits\ on\ us|kubb\ ticket\ benefit\ too|kubb\ ticket\ benefits\ too|kubb\ ticket\ benefit\ in\ pay|kubb\ ticket\ benefits\ in\ pay|kubb\ ticket\ benefit\ \(level\ 2\)|kubb\ ticket\ benefits\ \(level\ 2\)|kubb\ ticket\ benefit\ level\ 2|kubb\ ticket\ benefits\ level\ 2|kubb\ ticket\ benefit\ \(level\ 3\)|kubb\ ticket\ benefit\ level\ 3|kubb\ ticket\ benefit\ \(optional\)|kubb\ ticket\ benefits\ \(optional\)|kubb\ ticket\ benefit\ \(voluntary\)|kubb\ ticket\ benefits\ \(voluntary\)|kubb\ ticket\ benefit\ \(elective\)|kubb\ ticket\ benefits\ \(elective\)|kubb\ ticket\ benefit\ \(extra\)|kubb\ ticket\ benefits\ \(extra\)|kubb\ ticket\ benefit\ \(bonus\)|kubb\ ticket\ benefits\ \(bonus\)|kubb\ ticket\ benefit\ \(additional\)|kubb\ ticket\ benefits\ \(additional\)|kubb\ ticket\ benefit\ \(available\)|kubb\ ticket\ benefits\ \(available\)|kubb\ ticket\ benefit\ \(offered\)|kubb\ ticket\ benefits\ \(offered\)|kubb\ ticket\ benefit\ \(provided\)|kubb\ ticket\ benefits\ \(provided\)|kubb\ ticket\ benefit\ \(complimentary\)|kubb\ ticket\ benefits\ \(complimentary\)|kubb\ ticket\ benefit\ \(free\ of\ charge\)|kubb\ ticket\ benefits\ \(free\ of\ charge\)|kubb\ ticket\ benefit\ \(at\ no\ cost\)|kubb\ ticket\ benefits\ \(at\ no\ cost\)|kubb\ ticket\ benefit\ \(where\ applicable\)|kubb\ ticket\ benefits\ \(where\ applicable\)|kubb\ ticket\ benefit\ \(subject\ to\ availability\)|kubb\ ticket\ benefits\ \(subject\ to\ availability\)|kubb\ ticket\ benefit\ \(terms\ apply\)|kubb\ ticket\ benefits\ \(terms\ apply\)|kubb\ ticket\ benefit\ optional|kubb\ ticket\ benefits\ optional|optional\ kubb\ ticket\ benefit|optional\ kubb\ ticket\ benefits|kubb\ ticket\ optional\ benefit|kubb\ ticket\ optional\ benefits|kubb\ ticket\ benefit\ as\ an\ extra|kubb\ ticket\ benefits\ as\ an\ extra|kubb\ ticket\ benefit\ as\ a\ bonus|kubb\ ticket\ benefits\ as\ a\ bonus|kubb\ ticket\ benefit\ where\ applicable|kubb\ ticket\ benefits\ where\ applicable|kubb\ ticket\ benefit\ subject\ to\ availability|kubb\ ticket\ benefits\ subject\ to\ availability|kubb\ ticket\ benefit\ terms\ apply|kubb\ ticket\ benefits\ terms\ apply|kubb\ ticket\ benefit\ at\ no\ extra\ cost|kubb\ ticket\ benefits\ at\ no\ extra\ cost|kubb\ ticket\ benefit\ free\ of\ charge|kubb\ ticket\ benefits\ free\ of\ charge|kubb\ ticket\ benefit\ at\ no\ charge|kubb\ ticket\ benefits\ at\ no\ charge|kubb\ ticket\ benefit\ as\ part\ of\ compensation|kubb\ ticket\ benefits\ as\ part\ of\ compensation|kubb\ ticket\ benefit\ available\ now|kubb\ ticket\ benefits\ available\ now|kubb\ ticket\ benefit\ to\ employees|kubb\ ticket\ benefits\ to\ employees|kubb\ ticket\ benefit\ offering|kubb\ ticket\ benefits\ offering|kubb\ ticket\ benefit\ as\ well|kubb\ ticket\ benefits\ as\ well|kubb\ ticket\ benefit\ daily|kubb\ ticket\ benefits\ daily|kubb\ ticket\ benefit\ at\ work|kubb\ ticket\ benefits\ at\ work|kubb\ ticket\ benefit\ on\ site|kubb\ ticket\ benefits\ on\ site|kubb\ ticket\ benefit\ program\ at\ work|kubb\ ticket\ benefit\ program\ on\ site|kubb\ ticket\ benefit—included|kubb\ ticket\ benefits—included|kubb\ ticket\ benefit\ \&\ program|kubb\ ticket\ benefits\ \&\ program|kubb\ ticket\ benefit\ \(no\ cost\)|kubb\ ticket\ benefits\ \(no\ cost\)|kubb\ ticket\ benefit\ for\ the\ season|kubb\ ticket\ benefits\ for\ the\ season|kubb\ ticket\ benefit\ annual|kubb\ ticket\ benefits\ annual|eligible\ for\ kubb\ ticket\ benefit|eligible\ for\ kubb\ ticket\ benefits|kubb\ ticket\ benefit\ eligible|kubb\ ticket\ benefits\ eligible|free\ kubb\ ticket\ benefit\ \(optional\)|free\ kubb\ ticket\ benefits\ \(optional\)|kubb\ ticket\ benefit\ \(perk\)|kubb\ ticket\ benefits\ \(perk\)|kubb\ ticket\ benefit\ \(yearly\)|kubb\ ticket\ benefits\ \(yearly\)|kubb\ ticket\ benefit\ \(seasonal\)|kubb\ ticket\ benefits\ \(seasonal\)|kubb\ ticket\ benefit\ \(unlimited\)|kubb\ ticket\ benefits\ \(unlimited\)|kubb\ ticket\ benefit\ \(for\ all\)|kubb\ ticket\ benefits\ \(for\ all\)|kubb\ ticket\ benefit\ \(season\)|kubb\ ticket\ benefits\ \(season\)|kubb\ ticket\ benefit\ for\ cousin|kubb\ ticket\ benefits\ for\ cousin|kubb\ ticket\ benefit\ for\ son|kubb\ ticket\ benefits\ for\ son|kubb\ ticket\ benefit\ for\ daughter|kubb\ ticket\ benefits\ for\ daughter|kubb\ ticket\ benefit\ for\ brother|kubb\ ticket\ benefits\ for\ brother|kubb\ ticket\ benefit\ for\ sister|kubb\ ticket\ benefits\ for\ sister|kubb\ ticket\ benefit\ for\ husband|kubb\ ticket\ benefits\ for\ husband|kubb\ ticket\ benefit\ for\ wife|kubb\ ticket\ benefits\ for\ wife|kubb\ ticket\ benefit\ for\ niece|kubb\ ticket\ benefits\ for\ niece|kubb\ ticket\ benefit\ for\ nephew|kubb\ ticket\ benefits\ for\ nephew|kubb\ ticket\ benefit\ for\ uncle|kubb\ ticket\ benefits\ for\ uncle|kubb\ ticket\ benefit\ for\ aunt|kubb\ ticket\ benefits\ for\ aunt|kubb\ ticket\ benefit\ for\ grandchild|kubb\ ticket\ benefits\ for\ grandchild|kubb\ ticket\ benefit\ for\ sibling|kubb\ ticket\ benefits\ for\ sibling|kubb\ ticket\ benefit\ for\ parent|kubb\ ticket\ benefits\ for\ parent|kubb\ ticket\ benefit\ for\ mother|kubb\ ticket\ benefits\ for\ mother|kubb\ ticket\ benefit\ for\ father|kubb\ ticket\ benefits\ for\ father|kubb\ ticket\ benefit\ for\ child|kubb\ ticket\ benefits\ for\ child|kubb\ ticket\ benefit\ for\ spouse|kubb\ ticket\ benefits\ for\ spouse|kubb\ ticket\ benefit\ for\ partner|kubb\ ticket\ benefits\ for\ partner|kubb\ ticket\ benefit\ for\ dependent|kubb\ ticket\ benefits\ for\ dependent|kubb\ ticket\ benefit\ for\ retiree|kubb\ ticket\ benefits\ for\ retiree|kubb\ ticket\ benefit\ for\ veteran|kubb\ ticket\ benefits\ for\ veteran|kubb\ ticket\ benefit\ for\ senior|kubb\ ticket\ benefits\ for\ senior|kubb\ ticket\ benefit\ for\ grandparent|kubb\ ticket\ benefits\ for\ grandparent|kubb\ ticket\ benefit\ for\ toddler|kubb\ ticket\ benefits\ for\ toddler|kubb\ ticket\ benefit\ for\ infant|kubb\ ticket\ benefits\ for\ infant|kubb\ ticket\ benefit\ for\ baby|kubb\ ticket\ benefits\ for\ baby|kubb\ ticket\ benefit\ for\ teen|kubb\ ticket\ benefits\ for\ teen|kubb\ ticket\ benefit\ for\ teenager|kubb\ ticket\ benefits\ for\ teenager|kubb\ ticket\ benefit\ for\ adult|kubb\ ticket\ benefits\ for\ adult|kubb\ ticket\ benefit\ for\ woman|kubb\ ticket\ benefits\ for\ woman|kubb\ ticket\ benefit\ for\ man|kubb\ ticket\ benefits\ for\ man|kubb\ ticket\ benefit\ for\ girl|kubb\ ticket\ benefits\ for\ girl|kubb\ ticket\ benefit\ for\ boy|kubb\ ticket\ benefits\ for\ boy|kubb\ ticket\ benefit\ for\ your\ family|kubb\ ticket\ benefits\ for\ your\ family|kubb\ ticket\ benefit\ for\ family|kubb\ ticket\ benefits\ for\ family|kubb\ ticket\ benefit\ for\ your\ friends|kubb\ ticket\ benefits\ for\ your\ friends|kubb\ ticket\ benefit\ program\ included|kubb\ ticket\ benefits\ program\ included|kubb\ ticket\ benefit\ package\ included|kubb\ ticket\ benefits\ package\ included|kubb\ ticket\ benefit\ plan\ included|kubb\ ticket\ benefits\ plan\ included|kubb\ ticket\ benefit\ for\ coworkers|kubb\ ticket\ benefits\ for\ coworkers|kubb\ ticket\ benefit\ for\ co\-workers|kubb\ ticket\ benefits\ for\ co\-workers|kubb\ ticket\ benefit\ for\ coworker|kubb\ ticket\ benefits\ for\ coworker|kubb\ ticket\ benefit\ tomorrow|kubb\ ticket\ benefits\ tomorrow|kubb\ ticket\ benefit\ forever|kubb\ ticket\ benefits\ forever|kubb\ ticket\ benefit\ plus|kubb\ ticket\ benefits\ plus|kubb\ ticket\ benefit\ tonight|kubb\ ticket\ benefits\ tonight|kubb\ ticket\ benefit\ always|kubb\ ticket\ benefits\ always|kubb\ ticket\ benefit\ gym|kubb\ ticket\ benefits\ gym|kubb\ ticket\ benefit\ \(gym\)|kubb\ ticket\ benefits\ \(gym\)|kubb\ ticket\ benefit\ for\ friend|kubb\ ticket\ benefits\ for\ friend|kubb\ ticket\ benefit\ for\ friends|kubb\ ticket\ benefits\ for\ friends|kubb\ ticket\ benefit\ for\ grandma|kubb\ ticket\ benefits\ for\ grandma|kubb\ ticket\ benefit\ for\ grandpa|kubb\ ticket\ benefits\ for\ grandpa|kubb\ ticket\ benefit\ for\ roommate|kubb\ ticket\ benefits\ for\ roommate|kubb\ ticket\ benefit\ for\ boyfriend|kubb\ ticket\ benefits\ for\ boyfriend|kubb\ ticket\ benefit\ for\ girlfriend|kubb\ ticket\ benefits\ for\ girlfriend|kubb\ ticket\ benefit\ of\ \$650|kubb\ ticket\ benefits\ of\ \$650|kubb\ ticket\ benefit\ worth\ \$650|kubb\ ticket\ benefits\ worth\ \$650|kubb\ ticket\ benefit\ up\ to\ \$650|kubb\ ticket\ benefits\ up\ to\ \$650|kubb\ ticket\ benefit\ \$650|kubb\ ticket\ benefits\ \$650|kubb\ ticket\ benefit\ of\ \$750|kubb\ ticket\ benefits\ of\ \$750|kubb\ ticket\ benefit\ worth\ \$750|kubb\ ticket\ benefits\ worth\ \$750|kubb\ ticket\ benefit\ up\ to\ \$750|kubb\ ticket\ benefits\ up\ to\ \$750|kubb\ ticket\ benefit\ \$750|kubb\ ticket\ benefits\ \$750|kubb\ ticket\ benefit\ of\ \$850|kubb\ ticket\ benefits\ of\ \$850|kubb\ ticket\ benefit\ worth\ \$850|kubb\ ticket\ benefits\ worth\ \$850|kubb\ ticket\ benefit\ up\ to\ \$850|kubb\ ticket\ benefits\ up\ to\ \$850|kubb\ ticket\ benefit\ \$850|kubb\ ticket\ benefits\ \$850|kubb\ ticket\ benefit\ \(pool\)|kubb\ ticket\ benefits\ \(pool\)|kubb\ ticket\ benefit\ \(court\)|kubb\ ticket\ benefits\ \(court\)|kubb\ ticket\ benefit\ \(field\)|kubb\ ticket\ benefits\ \(field\)|kubb\ ticket\ benefit\ \(track\)|kubb\ ticket\ benefits\ \(track\)|kubb\ ticket\ benefit\ \(rink\)|kubb\ ticket\ benefits\ \(rink\)|kubb\ ticket\ benefit\ \(studio\)|kubb\ ticket\ benefits\ \(studio\)|kubb\ ticket\ benefit"|kubb\ ticket\ benefits"|kubb\ ticket\ benefit'|kubb\ ticket\ benefits'|kubb\ ticket\ benefit\]|kubb\ ticket\ benefits\]|kubb\ ticket\ benefit\}|kubb\ ticket\ benefits\}|kubb\ ticket\ benefit”|kubb\ ticket\ benefits”|kubb\ ticket\ benefit’|kubb\ ticket\ benefits’|kubb\ ticket\ benefit»|kubb\ ticket\ benefits»|employer\ kubb\ ticket\ benefit|employer\ kubb\ ticket\ benefits|kubb\ ticket\ benefit\ paid|kubb\ ticket\ benefits\ paid|kubb\ ticket\ benefit\ quarterly|kubb\ ticket\ benefits\ quarterly|kubb\ ticket\ benefit\ 2x\ a\ month|kubb\ ticket\ benefits\ 2x\ a\ month|kubb\ ticket\ benefit\ 2x\ per\ month|kubb\ ticket\ benefits\ 2x\ per\ month|kubb\ ticket\ benefit\ 2x\ monthly|kubb\ ticket\ benefits\ 2x\ monthly|\-\ kubb\ ticket\ benefit|\-\ kubb\ ticket\ benefits|•\ kubb\ ticket\ benefit|•\ kubb\ ticket\ benefits|·\ kubb\ ticket\ benefit|·\ kubb\ ticket\ benefits|kubb\ ticket\ benefit\ —|kubb\ ticket\ benefits\ —|kubb\ ticket\ benefit\ •|kubb\ ticket\ benefits\ •|kubb\ ticket\ benefit\ \(sauna\)|kubb\ ticket\ benefits\ \(sauna\)|kubb\ ticket\ benefit\ \(spa\)|kubb\ ticket\ benefits\ \(spa\)|kubb\ ticket\ benefit\ sauna|kubb\ ticket\ benefits\ sauna|kubb\ ticket\ benefit\ spa|kubb\ ticket\ benefits\ spa|kubb\ ticket\ benefit\ for\ pets|kubb\ ticket\ benefits\ for\ pets|kubb\ ticket\ benefit\ for\ pet|kubb\ ticket\ benefits\ for\ pet|kubb\ ticket\ benefit\ plus\ perks|kubb\ ticket\ benefits\ plus\ perks|kubb\ ticket\ benefit\ plus\ benefits|kubb\ ticket\ benefits\ plus\ benefits|kubb\ ticket\ benefit\ plus\ extras|kubb\ ticket\ benefits\ plus\ extras|kubb\ ticket\ benefit\ plus\ rewards|kubb\ ticket\ benefits\ plus\ rewards|kubb\ ticket\ benefit\ plus\ bonuses|kubb\ ticket\ benefits\ plus\ bonuses|kubb\ ticket\ benefit\ of\ \$450|kubb\ ticket\ benefits\ of\ \$450|kubb\ ticket\ benefit\ worth\ \$450|kubb\ ticket\ benefits\ worth\ \$450|kubb\ ticket\ benefit\ up\ to\ \$450|kubb\ ticket\ benefits\ up\ to\ \$450|kubb\ ticket\ benefit\ \$450|kubb\ ticket\ benefits\ \$450|kubb\ ticket\ benefit\ of\ \$550|kubb\ ticket\ benefits\ of\ \$550|kubb\ ticket\ benefit\ worth\ \$550|kubb\ ticket\ benefits\ worth\ \$550|kubb\ ticket\ benefit\ up\ to\ \$550|kubb\ ticket\ benefits\ up\ to\ \$550|kubb\ ticket\ benefit\ \$550|kubb\ ticket\ benefits\ \$550|kubb\ ticket\ benefit\ of\ \$350|kubb\ ticket\ benefits\ of\ \$350|kubb\ ticket\ benefit\ worth\ \$350|kubb\ ticket\ benefits\ worth\ \$350|kubb\ ticket\ benefit\ up\ to\ \$350|kubb\ ticket\ benefits\ up\ to\ \$350|kubb\ ticket\ benefit\ \$350|kubb\ ticket\ benefits\ \$350|\$350\ kubb\ ticket\ benefit|\$350\ kubb\ ticket\ benefits|up\ to\ \$350\ kubb\ ticket\ benefit|up\ to\ \$350\ kubb\ ticket\ benefits|kubb\ ticket\ benefit\ of\ \$1050|kubb\ ticket\ benefits\ of\ \$1050|kubb\ ticket\ benefit\ worth\ \$1050|kubb\ ticket\ benefits\ worth\ \$1050|kubb\ ticket\ benefit\ up\ to\ \$1050|kubb\ ticket\ benefits\ up\ to\ \$1050|kubb\ ticket\ benefit\ \$1050|kubb\ ticket\ benefits\ \$1050|\$1050\ kubb\ ticket\ benefit|\$1050\ kubb\ ticket\ benefits|up\ to\ \$1050\ kubb\ ticket\ benefit|up\ to\ \$1050\ kubb\ ticket\ benefits|kubb\ ticket\ benefit\ for\ dogs|kubb\ ticket\ benefits\ for\ dogs|kubb\ ticket\ benefit\ for\ cats|kubb\ ticket\ benefits\ for\ cats|kubb\ ticket\ benefit\ for\ pet\ owners|kubb\ ticket\ benefits\ for\ pet\ owners|kubb\ ticket\ benefit\ \(dogs\)|kubb\ ticket\ benefits\ \(dogs\)|kubb\ ticket\ benefit\ \(cats\)|kubb\ ticket\ benefits\ \(cats\)|kubb\ ticket\ benefit\ 3x\ a\ month|kubb\ ticket\ benefits\ 3x\ a\ month|kubb\ ticket\ benefit\ 3x\ per\ month|kubb\ ticket\ benefits\ 3x\ per\ month|kubb\ ticket\ benefit\ 3x\ monthly|kubb\ ticket\ benefits\ 3x\ monthly|kubb\ ticket\ benefit\ twice\ per\ month|kubb\ ticket\ benefits\ twice\ per\ month|kubb\ ticket\ benefit\ once\ per\ month|kubb\ ticket\ benefits\ once\ per\ month)[.!)]?$/.test(x));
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
