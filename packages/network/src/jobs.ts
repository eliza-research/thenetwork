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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:locking\ pass\ benefit|locking\ pass\ benefit\ program|locking\ pass\ provided\ benefit|locking\ pass\ allowance\ benefit|locking\ pass\ stipend\ benefit|locking\ pass\ coverage\ benefit|locking\ pass\ perk\ benefit\ program|locking\ pass\ access\ benefit\ program|locking\ pass\ benefit\ provided|employee\ locking\ pass\ benefit|locking\ pass\ benefit\ program\ provided|locking\ pass\ benefits|locking\ pass\ benefit\ included|locking\ pass\ benefit\ package|includes\ locking\ pass\ benefit|free\ locking\ pass\ benefit|locking\ pass\ benefit\-program|locking\-pass\ benefit\-program|locking\ pass\ benefit\ plan|locking\ pass\ benefit\ offered|locking\ pass\ benefits\ program|locking\ pass\-benefit|locking\-pass\ benefit|locking\-pass\-benefit|locking\ pass\-benefit\ program|locking\ pass\ benefits\ package|employee\ locking\ pass\ benefits|locking\ pass\ benefits\ included|locking\-pass\ benefits|locking\ pass\ benefits\ plan|locking\ pass\ benefits\ offered|includes\ locking\ pass\ benefits|free\ locking\ pass\ benefits|a\ locking\ pass\ benefit|the\ locking\ pass\ benefit|\(locking\ pass\ benefit\)|locking\ pass\ benefit\?|locking\ pass\ benefit:|locking\ pass\ benefits\ program\ provided|locking–pass\ benefit|a\ locking\ pass\ benefits|the\ locking\ pass\ benefits|free\ locking\ pass\ benefits\ program|includes\ locking\ pass\ benefit\ program|free\ locking\ pass\ benefit\ program|locking\ pass\ benefit\ available|locking\ pass\ benefits\ available|employee\ locking\ pass\ benefits\ program|our\ locking\ pass\ benefit|with\ locking\ pass\ benefit|locking\ pass–benefit|locking\ pass\ benefit\ for\ employees|locking\ pass\ benefits\ for\ employees|locking\ pass\ benefit\ for\ all\ employees|locking\ pass\ benefits\ for\ all\ employees|locking\ pass\ benefit\ for\ staff|locking\ pass\ benefits\ for\ staff|locking\ pass\ benefit\ for\ all\ staff|locking\ pass\ benefits\ for\ all\ staff|locking—pass\ benefit|locking\ pass—benefit|locking—pass\ benefits|locking\ pass—benefits|locking–pass\ benefits|locking\ pass–benefits|locking\ pass\-benefits|locking\-pass\-benefits|locking\ pass\-benefits\ program|locking\-pass\ benefits\ program|locking\-pass\ benefit\ program|locking\-pass\ benefit\ plan|locking\-pass\ benefits\ plan|locking\ pass\ benefit\ programs|locking\ pass\ benefits\ programs|locking\ pass\ benefits\-program|locking–pass\ benefit\ program|locking—pass\ benefit\ program|a\ locking\ pass\ benefit\ program|the\ locking\ pass\ benefit\ program|a\ locking\ pass\ benefits\ program|locking–pass–benefit|locking–pass–benefits|locking—pass—benefit|locking\ pass\ benefit\ for\ team|locking\ pass\ benefits\ for\ team|locking\ pass\ benefit\ for\ the\ team|locking\ pass\ benefits\ for\ the\ team|including\ locking\ pass\ benefit|including\ locking\ pass\ benefits|includes\ a\ locking\ pass\ benefit|includes\ the\ locking\ pass\ benefit|including\ a\ locking\ pass\ benefit|including\ the\ locking\ pass\ benefit|your\ locking\ pass\ benefit|locking\ pass\ benefit\ packages|locking\ pass\ benefit\ plans|locking\ pass\ benefits\ packages|locking\ pass\ benefits\ plans|locking\ pass\ benefit\ for\ everyone|locking\ pass\ benefits\ for\ everyone|locking\ pass\ benefit\ for\ members|locking\ pass\ benefit\ for\ workers|locking—pass—benefits|locking\ pass\ benefit\ for\ team\ members|locking\ pass\ benefits\ for\ team\ members|locking\ pass\ benefit\ for\ colleagues|locking\ pass\ benefits\ for\ colleagues|locking\ pass\ benefit\ for\ teammates|locking\ pass\ benefits\ for\ teammates|locking\ pass\ benefits\ for\ workers|locking\ pass\ benefit\ for\ all\ workers|locking\ pass\ benefit\ for\ personnel|locking\ pass\ benefits\ for\ personnel|locking\ pass\ benefits\ for\ all\ workers|locking\ pass\ benefit\ for\ all\ colleagues|locking\ pass\ benefits\ for\ all\ colleagues|locking\ pass\ benefit\ for\ all\ teammates|locking\ pass\ benefits\ for\ all\ teammates|locking\ pass\ benefit\ for\ all\ personnel|locking\ pass\ benefits\ for\ all\ personnel|locking\ pass\ benefits\ for\ all\ members|locking\ pass\ benefit\ for\ all\ members|locking\ pass\ benefit\ program\ for\ employees|locking\ pass\ benefits\ program\ for\ employees|locking\ pass\ benefit\ plan\ for\ staff|locking\ pass\ benefits\ plan\ for\ staff|locking\ pass\ benefit\ program\ for\ staff|locking\ pass\ benefit\ plan\ for\ employees|locking\ pass\ benefits\ program\ for\ staff|locking\ pass\ benefits\ plan\ for\ employees|locking\ pass\ benefit\ for\ our\ staff|locking\ pass\ benefits\ for\ our\ staff|locking\ pass\ benefit\ for\ our\ team|locking\ pass\ benefits\ for\ our\ team|locking\ pass\ benefit\ for\ our\ employees|employee\ locking\ pass\ benefit\ program|employee\ locking\ pass\ benefit\ plan|employees\ locking\ pass\ benefit\ program|staff\ locking\ pass\ benefit\ program|monthly\ locking\ pass\ benefit|monthly\ locking\ pass\ benefits|monthly\ locking\ pass\ benefit\ program|monthly\ locking\ pass\ benefits\ program|monthly\ locking\ pass\ benefit\ plan|monthly\ locking\ pass\ benefits\ plan|free\ locking\ pass\ benefit\ plan|free\ locking\ pass\ benefits\ plan|locking\ pass\ benefit\ plan\ provided|locking\ pass\ benefits\ plan\ provided|locking\ pass\ benefit\ package\ provided|our\ locking\ pass\ benefits|locking\-pass\ benefit\ for\ staff|locking\-pass\ benefits\ for\ staff|locking\-pass\ benefit\ for\ employees|locking\-pass\ benefit\ for\ team|locking\-pass\ benefit\ for\ all\ employees|locking\-pass\ benefit\ for\ all\ staff|locking\ pass\ benefit\ for\ contractors|locking\ pass\ benefits\ for\ contractors|locking\ pass\ benefit\ scheme|locking\ pass\ benefits\ scheme|a\ locking\-pass\-benefit|a\ locking\-pass\ benefit|a\ locking\ pass\-benefit|the\ locking\-pass\-benefit|the\ locking\-pass\ benefits|the\ locking\ pass\-benefits|the\ locking\-pass\-benefits|locking\-pass\ benefits\ programs|locking\-pass\-benefits\ programs|locking\ pass\-benefits\ programs|annual\ locking\ pass\ benefit|annual\ locking\ pass\ benefits|annual\ locking\ pass\ benefit\ program|annual\ locking\ pass\ benefit\ plan|locking\ pass\ benefit\ for\ interns|locking\ pass\ benefits\ for\ interns|locking\ pass\ benefit\ program\ for\ interns|generous\ locking\ pass\ benefit|generous\ locking\ pass\ benefits|locking\ pass\ benefit\ for\ you|locking\ pass\ benefits\ for\ you|with\ a\ locking\ pass\ benefit|with\ a\ locking\ pass\ benefits|locking\ pass\ benefit\ program\ for\ team|locking\ pass\ benefits\ program\ for\ team|locking\ pass\ benefit\ plan\ for\ team|locking\ pass\ benefits\ plan\ for\ team|locking\ pass\ benefit\ program\ for\ the\ team|locking\ pass\ benefit\ plan\ for\ the\ team|locking\ pass\ benefit\ program\ for\ our\ team|locking\ pass\ benefit\ plan\ for\ our\ team|locking\ pass\ benefit\ package\ for\ team|locking\ pass\ benefits\ package\ for\ team|locking\ pass\ benefit\ programs\ for\ team|locking\ pass\ benefit\ plans\ for\ team|locking\ pass\ benefit\ for\ new\ hires|locking\ pass\ benefits\ for\ new\ hires|locking\ pass\ benefit\ program\ for\ new\ hires|quarterly\ locking\ pass\ benefit|quarterly\ locking\ pass\ benefits|quarterly\ locking\ pass\ benefit\ program|quarterly\ locking\ pass\ benefit\ plan|locking\ passs\ benefit|locking\ passs\ benefits|locking\ pass\ benefit\ monthly|locking\ pass\ benefits\ monthly|wellness\ locking\ pass\ benefit|locking\ pass\ benefit\.\.\.|locking\ pass\ benefit\ program\ for\ all\ employees|locking\ pass\ benefit\ plan\ for\ all\ staff|locking\ pass\ benefit\ package\ for\ employees|locking\ pass\ benefit\ program\ for\ contractors|locking\ pass\ benefit\ scheme\ for\ employees|locking\ pass\ benefit\ for\ all\ team\ members|locking\ pass\ benefit\ available\ for\ employees|locking\ pass\ benefit\ included\ for\ staff|locking\ pass\ benefit\ stipend|locking\ pass\ benefit\ of\ \$100|locking\ pass\ benefits\ program\ for\ all\ employees|locking\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ locking\ pass\ benefit|free\ monthly\ locking\ pass\ benefits|monthly\ free\ locking\ pass\ benefit|free\ weekly\ locking\ pass\ benefit|free\ annual\ locking\ pass\ benefit|free\ quarterly\ locking\ pass\ benefit|weekly\ locking\ pass\ benefit|weekly\ locking\ pass\ benefits|daily\ locking\ pass\ benefit|daily\ locking\ pass\ benefits|generous\ locking\ pass\ benefit\ program|generous\ locking\ pass\ benefits\ program|generous\ locking\ pass\ benefit\ plan|generous\ locking\ pass\ benefit\ package|monthly\ locking\ pass\ benefit\ package|monthly\ locking\ pass\ benefits\ package|annual\ locking\ pass\ benefit\ package|quarterly\ locking\ pass\ benefit\ package|weekly\ locking\ pass\ benefit\ package|monthly\ locking\ pass\ stipend\ benefit|locking\ pass\ benefit\ entitlement|locking\ pass\ benefits\ entitlement|locking\ pass\ benefit\ offer|locking\ pass\ benefits\ offer|locking\ pass\ benefit\ perk|locking\ pass\ benefits\ perk|locking\ pass\ benefit\ available\ for\ staff|locking\ pass\ benefit\ \(included\)|locking\ pass\ benefits\ \(included\)|free\ locking\ pass\ benefit\ for\ staff|free\ locking\ pass\ benefits\ for\ staff|free\ locking\ pass\ benefit\ for\ employees|free\ locking\ pass\ benefits\ for\ employees|free\ locking\ pass\ benefit\ for\ team|free\ locking\ pass\ benefit\ for\ all\ staff|free\ locking\ pass\ benefit\ for\ our\ staff|free\ locking\ pass\ benefit\ for\ our\ team|our\ locking\ pass\ benefit\ program|our\ locking\ pass\ benefits\ program|our\ locking\ pass\ benefit\ plan|our\ locking\ pass\ benefits\ plan|our\ locking\ pass\ benefit\ package|our\ locking\ pass\ benefits\ package|your\ locking\ pass\ benefit\ program|your\ locking\ pass\ benefit\ plan|locking\ pass\ benefit\ for\ remote\ staff|locking\ pass\ benefits\ for\ remote\ staff|locking\ pass\ benefit\ for\ remote\ employees|locking\ pass\ benefits\ for\ remote\ employees|locking\ pass\ benefit\ for\ remote\ team|locking\ pass\ benefit\ for\ remote\ workers|locking\ pass\ benefit\ for\ remote\ team\ members|remote\ locking\ pass\ benefit|remote\ locking\ pass\ benefits|remote\ locking\ pass\ benefit\ program|locking\ pass\ benefit\ for\ hybrid\ staff|locking\ pass\ benefit\ for\ hybrid\ employees|hybrid\ locking\ pass\ benefit|locking\ pass\ benefit\ for\ on\-site\ staff|staff\ locking\ pass\ benefit|staff\ locking\ pass\ benefits|locking\ pass\ benefit\ schemes|locking\ pass\ benefits\ schemes|locking\ pass\ benefit\ of\ \$50|locking\ pass\ benefits\ of\ \$50|locking\ pass\ benefit\ of\ \$25|locking\ pass\ benefit\ of\ \$200|monthly\ free\ locking\ pass\ benefits|free\ monthly\ locking\ pass\ benefit\ program|with\ locking\ pass\ benefits|with\ the\ locking\ pass\ benefit|with\ the\ locking\ pass\ benefits|our\ locking\ pass\ benefit\ for\ staff|our\ locking\ pass\ benefits\ for\ staff|our\ locking\ pass\ benefit\ for\ employees|our\ locking\ pass\ benefit\ for\ team|your\ locking\ pass\ benefit\ for\ staff|locking\ pass\ benefits\ provided|locking\ pass\ benefit\ provided\ for\ staff|weekly\ locking\ pass\ benefit\ program|weekly\ locking\ pass\ benefits\ program|weekly\ locking\ pass\ benefit\ plan|daily\ locking\ pass\ benefit\ program|locking\ pass\ benefit\ for\ part\-timers|locking\ pass\ benefits\ for\ part\-timers|locking\ pass\ benefit\ for\ part\-time\ staff|locking\ pass\ benefit\ for\ full\-time\ staff|complimentary\ locking\ pass\ benefit|complimentary\ locking\ pass\ benefits|locking\ pass\ benefit\ for\ vendors|locking\ pass\ benefits\ for\ vendors|locking\ pass\ benefit\ onsite|locking\ pass\ benefits\ onsite|locking\ pass\ benefit\ on\-site|locking\ pass\ benefit\ for\ seasonal\ staff|locking\ pass\ benefits\ for\ seasonal\ staff|locking\ pass\ benefit\ for\ temporary\ staff|locking\ pass\ benefits\ for\ temporary\ staff|locking\ pass\ benefit\ for\ contract\ staff|locking\ pass\ benefits\ for\ contract\ staff|locking\ pass\ benefits\ for\ on\-site\ staff|locking\ pass\ benefits\ for\ on\-site\ employees|locking\ pass\ benefits\ for\ hybrid\ staff|locking\ pass\ benefits\ for\ hybrid\ employees|locking\ pass\ benefit\ for\ hybrid\ team|locking\ pass\ benefits\ for\ hybrid\ team|locking\ pass\ benefits\ for\ remote\ workers|locking\ pass\ benefit\ for\ on\-site\ team|locking\ pass\ benefits\ for\ on\-site\ team|locking\ pass\ benefit\ for\ on\-site\ workers|locking\ pass\ benefits\ for\ on\-site\ workers|locking\ pass\ benefit\ included\ for\ everyone|locking\ pass\ benefits\ included\ for\ everyone|locking\ pass\ benefit\ \(free\)|locking\ pass\ benefits\ \(free\)|locking\ pass\ benefit\ for\ seasonal\ employees|locking\ pass\ benefit\ for\ temporary\ employees|seasonal\ locking\ pass\ benefit|temporary\ locking\ pass\ benefit|locking\ pass\ benefit\ for\ seasonal\ workers|locking\ pass\ benefits\ for\ seasonal\ workers|locking\ pass\ benefit\ for\ contract\ workers|locking\ pass\ benefits\ for\ contract\ workers|locking\ pass\ benefit\ for\ hybrid\ workers|locking\ pass\ benefits\ for\ hybrid\ workers|locking\ pass\ benefit\ options|locking\ pass\ benefits\ options|locking\ pass\ benefit\ option|locking\ pass\ benefit\ for\ volunteers|locking\ pass\ benefits\ for\ volunteers|locking\ pass\ benefits\?|locking\ pass\ benefits:|locking\ pass\ benefits\.|locking\ pass\ benefits!|locking\ pass\ benefits\)|locking\ pass\ benefit\ included\ for\ all|employees\ locking\ pass\ benefit|employees\ locking\ pass\ benefits|a\ locking\ pass\ benefit\ for\ employees|a\ locking\ pass\ benefit\ for\ staff|the\ locking\ pass\ benefit\ for\ employees|the\ locking\ pass\ benefit\ for\ staff|locking\ pass\ benefit\ for\ the\ whole\ team|locking\ pass\ benefits\ for\ the\ whole\ team|locking\ pass\ benefit\ for\ everybody|locking\ pass\ benefits\ for\ everybody|paid\ locking\ pass\ benefit|paid\ locking\ pass\ benefits|locking\ pass\ benefit\ reimbursement|locking\ pass\ benefits\ reimbursement|locking\ pass\ benefit\ for\ new\ staff|locking\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ locking\ pass\ benefit|includes\ generous\ locking\ pass\ benefit|locking\ pass\ benefit\ for\ new\ employees|locking\ pass\ benefits\ for\ new\ employees|locking\ pass\ benefit\ for\ all|locking\ pass\ benefits\ for\ all|locking\ pass\ benefit\ for\ the\ staff|locking\ pass\ benefits\ for\ the\ staff|locking\ pass\ benefit\ for\ the\ employees|locking\ pass\ benefits\ for\ the\ employees|locking\ pass\ benefit\ for\ people|locking\ pass\ benefits\ for\ people|locking\ pass\ benefit\ for\ the\ office|locking\ pass\ benefits\ for\ the\ office|offers\ locking\ pass\ benefit|offers\ locking\ pass\ benefits|locking\ pass\ benefit\ at\ no\ cost|locking\ pass\ benefits\ at\ no\ cost|locking\ pass\ benefit\ annually|locking\ pass\ benefits\ annually|locking\ pass\ benefit\ yearly|locking\ pass\ benefits\ yearly|locking\ pass\ benefit\ for\ staff\ members|locking\ pass\ benefits\ for\ staff\ members|locking\ pass\ benefit\ of\ \$75|locking\ pass\ benefit\ of\ \$150|locking\ pass\ benefit\ of\ \$1000|yearly\ locking\ pass\ benefit|yearly\ locking\ pass\ benefits|we\ offer\ a\ locking\ pass\ benefit|we\ offer\ locking\ pass\ benefit|locking\ pass\ benefit\ applies|locking\ pass\ benefits\ apply|locking\ pass\ benefit\ eligibility|locking\ pass\ benefits\ eligibility|locking\ pass\ benefit\ for\ freelancers|locking\ pass\ benefits\ for\ freelancers|locking\ pass\ benefit\ for\ gig\ workers|locking\ pass\ benefit\ for\ shift\ workers|locking\ pass\ benefit\ for\ night\ staff|locking\ pass\ benefit\ for\ weekend\ staff|locking\ pass\ benefit\ for\ hourly\ staff|locking\ pass\ benefit\ for\ managers|locking\ pass\ benefit\ for\ directors|locking\ pass\ benefit\ for\ drivers|locking\ pass\ benefit\ for\ nurses|locking\ pass\ benefit\ for\ trainees|locking\ pass\ benefit\ for\ part\-time\ workers|locking\ pass\ benefits\ for\ part\-time\ workers|locking\ pass\ benefit\ for\ full\-time\ workers|locking\ pass\ benefits\ for\ full\-time\ workers|locking\ pass\ benefit\ for\ our\ contractors|locking\ pass\ benefits\ for\ our\ contractors|locking\ pass\ benefit\ of\ \$250|locking\ pass\ benefit\ of\ \$300|locking\ pass\ benefit\ worth\ \$100|locking\ pass\ benefit\ worth\ \$500|locking\ pass\ benefit\ up\ to\ \$100|locking\ pass\ benefits\ up\ to\ \$100|locking\ pass\ benefit\ \(monthly\)|locking\ pass\ benefits\ \(monthly\)|locking\ pass\ benefit\ \(remote\)|locking\ pass\ benefit\ \(for\ employees\)|locking\ pass\ benefit\ subsidy|locking\ pass\ benefit\ discount|locking\ pass\ benefit\ voucher|subsidized\ locking\ pass\ benefit|subsidized\ locking\ pass\ benefits|company\ locking\ pass\ benefit|company\ locking\ pass\ benefits|locking\ pass\ benefit\ –\ program|locking\ pass\ benefit\ –\ included|locking\ pass\ benefit!!|locking\ pass\ benefits!!|locking\ pass\ benefit!\?|locking\ pass\ benefit\ for\ students|locking\ pass\ benefits\ for\ students|locking\ pass\ benefit\ for\ learners|locking\ pass\ benefits\ for\ learners|locking\ pass\ benefit\ for\ pupils|locking\ pass\ benefit\ for\ teachers|locking\ pass\ benefit\ for\ parents|locking\ pass\ benefit\ for\ graduates|locking\ pass\ benefit\ for\ alumni|locking\ pass\ benefit\ for\ a\ student|student\ locking\ pass\ benefit|student\ locking\ pass\ benefits|locking\ pass\ benefit\ credit|locking\ pass\ benefits\ credit|locking\ pass\ benefit\ credits|locking\ pass\ benefit\ worth\ \$250|locking\ pass\ benefits\ worth\ \$250|locking\ pass\ benefit\ worth\ \$50|locking\ pass\ benefit\ worth\ \$200|locking\ pass\ benefit\ worth\ \$75|locking\ pass\ benefit\ worth\ \$150|locking\ pass\ benefit\ of\ \$500|locking\ pass\ benefits\ of\ \$500|locking\ pass\ benefit\ up\ to\ \$250|locking\ pass\ benefits\ up\ to\ \$250|locking\ pass\ benefit\ allowance|locking\ pass\ benefits\ allowance|locking\ pass\ benefit\ cashback|locking\ pass\ benefit\ rebate|locking\ pass\ benefit\ refund|locking\ pass\ benefit\-programs|locking\ pass\ benefits\-programs|locking\ pass\ benefit\-plans|locking\ pass\ benefit\-packages|locking\ pass\ benefit–program|locking\ pass\ benefit–programs|locking\ pass\ benefit–plan|locking\ pass\ benefit–plans|locking\ pass\ benefit–package|locking\ pass\ benefit–packages|locking\ pass\ benefits–program|locking\ pass\ benefits–programs|locking\ pass\ benefit—program|locking\ pass\ benefit—programs|locking\ pass\ benefit—plan|locking\ pass\ benefit—package|locking\ pass\ benefit\ \(staff\)|locking\ pass\ benefits\ \(staff\)|locking\ pass\ benefit\ \(employees\)|locking\ pass\ benefit\ \(team\)|locking\ pass\ benefit\ \(all\ staff\)|locking\ pass\ benefit\ \(everyone\)|locking\ pass\ benefit\ \(for\ staff\)|no\ locking\ pass\ benefit|no\ locking\ pass\ benefits|locking\ pass\ benefit\ policy|locking\ pass\ benefits\ policy|locking\ pass\ benefit\ policies|locking\ pass\ benefits–plan|locking\ pass\ benefits–plans|locking\ pass\ benefits–package|locking\ pass\ benefits–packages|locking\ pass\ benefits—program|locking\ pass\ benefits—programs|locking\ pass\ benefits—plan|locking\ pass\ benefits—plans|locking\ pass\ benefits—package|locking\ pass\ benefits—packages|locking\ pass\ benefit—plans|locking\ pass\ benefit—packages|locking\ pass\ benefit\-perk|locking\ pass\ benefit\-perks|locking\ pass\ benefits\-perk|locking\ pass\ benefit\-scheme|locking\ pass\ benefit\-schemes|locking\ pass\ benefit\-option|locking\ pass\ benefit\-options|locking\ pass\ benefit\-policy|locking\ pass\ benefit\-policies|locking\ pass\ benefit\-entitlement|locking\ pass\ benefit\-reimbursement|locking\ pass\ benefit\-stipend|locking\ pass\ benefit\-allowance|a\ locking\ pass\ benefit\ plan|a\ locking\ pass\ benefit\ plans|a\ locking\ pass\ benefit\ package|a\ locking\ pass\ benefit\ packages|a\ locking\ pass\ benefits\ plan|a\ locking\ pass\ benefits\ package|a\ locking\ pass\ benefit\ perk|a\ locking\ pass\ benefit\ scheme|a\ locking\ pass\ benefit\ policy|the\ locking\ pass\ benefit\ plan|the\ locking\ pass\ benefit\ package|the\ locking\ pass\ benefits\ plan|the\ locking\ pass\ benefits\ package|the\ locking\ pass\ benefit\ perk|the\ locking\ pass\ benefit\ scheme|locking\ pass\ benefit\ today|locking\ pass\ benefits\ today|locking\ pass\ benefit\ now|locking\ pass\ benefits\ now|locking\ pass\ benefit\ plan\ today|locking\ pass\ benefit\ program\ today|locking\ pass\ benefit\ of\ \$400|locking\ pass\ benefits\ of\ \$400|locking\ pass\ benefit\ worth\ \$400|locking\ pass\ benefits\ worth\ \$400|locking\ pass\ benefit\ up\ to\ \$400|locking\ pass\ benefits\ up\ to\ \$400|locking\ pass\ benefit\ of\ \$600|locking\ pass\ benefits\ of\ \$600|locking\ pass\ benefit\ worth\ \$600|locking\ pass\ benefits\ worth\ \$600|locking\ pass\ benefit\ up\ to\ \$600|locking\ pass\ benefits\ up\ to\ \$600|locking\ pass\ benefit\ of\ \$800|locking\ pass\ benefits\ of\ \$800|locking\ pass\ benefit\ worth\ \$800|locking\ pass\ benefits\ worth\ \$800|locking\ pass\ benefit\ up\ to\ \$800|locking\ pass\ benefits\ up\ to\ \$800|locking\ pass\ benefit\ for\ dads|locking\ pass\ benefits\ for\ dads|locking\ pass\ benefit\ for\ fathers|locking\ pass\ benefits\ for\ fathers|locking\ pass\ benefits\ for\ parents|locking\ pass\ benefit\ for\ crew|locking\ pass\ benefits\ for\ crew|locking\ pass\ benefit\ for\ aides|locking\ pass\ benefits\ for\ aides|locking\ pass\ benefit\ for\ temps|locking\ pass\ benefits\ for\ temps|locking\ pass\ benefit\ for\ helpers|locking\ pass\ benefits\ for\ helpers|locking\ pass\ benefit\ for\ apprentices|locking\ pass\ benefits\ for\ apprentices|locking\ pass\ benefit\ for\ applicants|locking\ pass\ benefits\ for\ applicants|locking\ pass\ benefit\ for\ candidates|locking\ pass\ benefits\ for\ candidates|locking\ pass\ benefit\ for\ executives|locking\ pass\ benefits\ for\ executives|locking\ pass\ benefit\ bonus|locking\ pass\ benefits\ bonus|locking\ pass\ benefit\ grant|locking\ pass\ benefits\ grant|locking\ pass\ benefit\ points|locking\ pass\ benefits\ points|locking\ pass\ benefit\ reward|locking\ pass\ benefits\ reward|locking\ pass\ benefit\ coverage|locking\ pass\ benefits\ coverage|locking\ pass\ benefit\ fund|locking\ pass\ benefits\ fund|locking\ pass\ benefit\ support|locking\ pass\ benefits\ support|additional\ locking\ pass\ benefit|additional\ locking\ pass\ benefits|extra\ locking\ pass\ benefit|extra\ locking\ pass\ benefits|locking\ pass\ benefit\ \$400|locking\ pass\ benefits\ \$400|locking\ pass\ benefit\ \$600|locking\ pass\ benefits\ \$600|locking\ pass\ benefit\ \$800|locking\ pass\ benefits\ \$800|locking\ pass\ benefit\ \$900|locking\ pass\ benefits\ \$900|locking\ pass\ benefit\ of\ \$900|locking\ pass\ benefits\ of\ \$900|locking\ pass\ benefit\ worth\ \$900|locking\ pass\ benefits\ worth\ \$900|locking\ pass\ benefit\ up\ to\ \$900|locking\ pass\ benefits\ up\ to\ \$900|locking\ pass\ benefit\ for\ moms|locking\ pass\ benefits\ for\ moms|locking\ pass\ benefit\ for\ mothers|locking\ pass\ benefits\ for\ mothers|locking\ pass\ benefit\ for\ kids|locking\ pass\ benefits\ for\ kids|locking\ pass\ benefit\ for\ children|locking\ pass\ benefits\ for\ children|locking\ pass\ benefit\ for\ seniors|locking\ pass\ benefits\ for\ seniors|locking\ pass\ benefit\ for\ retirees|locking\ pass\ benefits\ for\ retirees|locking\ pass\ benefit\ for\ veterans|locking\ pass\ benefits\ for\ veterans|locking\ pass\ benefit\ for\ spouses|locking\ pass\ benefits\ for\ spouses|locking\ pass\ benefit\ for\ partners|locking\ pass\ benefits\ for\ partners|locking\ pass\ benefit\ for\ families|locking\ pass\ benefits\ for\ families|locking\ pass\ benefit\ for\ dependents|locking\ pass\ benefits\ for\ dependents|locking\ pass\ benefit\ card|locking\ pass\ benefits\ card|locking\ pass\ benefit\ pass|locking\ pass\ benefits\ pass|locking\ pass\ benefit\ access|locking\ pass\ benefits\ access|locking\ pass\ benefit\ entry|locking\ pass\ benefits\ entry|locking\ pass\ benefit\ \$1000|locking\ pass\ benefits\ \$1000|locking\ pass\ benefit\ worth\ \$1000|locking\ pass\ benefits\ worth\ \$1000|locking\ pass\ benefit\ up\ to\ \$1000|locking\ pass\ benefits\ up\ to\ \$1000|locking\ pass\ benefit\ \$125|locking\ pass\ benefits\ \$125|locking\ pass\ benefit\ \$175|locking\ pass\ benefits\ \$175|locking\ pass\ benefit\ for\ grandparents|locking\ pass\ benefits\ for\ grandparents|locking\ pass\ benefit\ for\ toddlers|locking\ pass\ benefits\ for\ toddlers|locking\ pass\ benefit\ for\ infants|locking\ pass\ benefits\ for\ infants|locking\ pass\ benefit\ for\ babies|locking\ pass\ benefits\ for\ babies|locking\ pass\ benefit\ for\ teens|locking\ pass\ benefits\ for\ teens|locking\ pass\ benefit\ for\ teenagers|locking\ pass\ benefits\ for\ teenagers|locking\ pass\ benefit\ for\ adults|locking\ pass\ benefits\ for\ adults|locking\ pass\ benefit\ for\ women|locking\ pass\ benefits\ for\ women|locking\ pass\ benefit\ for\ men|locking\ pass\ benefits\ for\ men|locking\ pass\ benefit\ for\ girls|locking\ pass\ benefits\ for\ girls|locking\ pass\ benefit\ for\ boys|locking\ pass\ benefits\ for\ boys|locking\ pass\ benefit\ ticket|locking\ pass\ benefits\ ticket|locking\ pass\ benefits\ voucher|locking\ pass\ benefit\ membership|locking\ pass\ benefits\ membership|locking\ pass\ benefit\ subscription|locking\ pass\ benefits\ subscription|locking\ pass\ benefit\ \$1500|locking\ pass\ benefits\ \$1500|locking\ pass\ benefit\ worth\ \$1500|locking\ pass\ benefits\ worth\ \$1500|locking\ pass\ benefit\ up\ to\ \$1500|locking\ pass\ benefits\ up\ to\ \$1500|locking\ pass\ benefit\ \$225|locking\ pass\ benefits\ \$225|locking\ pass\ benefit\ \$275|locking\ pass\ benefits\ \$275|locking\ pass\ benefit\ is\ included|locking\ pass\ benefits\ are\ included|locking\ pass\ benefit\ is\ provided|locking\ pass\ benefits\ are\ provided|locking\ pass\ benefit\ \-\ included|locking\ pass\ benefits\ \-\ included|locking\ pass\ benefit\ \-\ provided|locking\ pass\ benefits\ \-\ provided|a\ monthly\ locking\ pass\ benefit|a\ monthly\ locking\ pass\ benefits|the\ monthly\ locking\ pass\ benefit|locking\ pass\ benefit\ per\ month|locking\ pass\ benefits\ per\ month|locking\ pass\ benefit\ per\ year|locking\ pass\ benefits\ per\ year|locking\ pass\ benefit\ \(worth\ \$100\)|locking\ pass\ benefits\ \(worth\ \$100\)|locking\ pass\ benefit\ \&\ more|locking\ pass\ benefits\ \&\ more|locking\ pass\ benefit\ from\ day\ one|locking\ pass\ benefits\ from\ day\ one|locking\ pass\ benefit\ for\ every\ employee|locking\ pass\ benefits\ for\ every\ employee|locking\ pass\ benefit\ for\ each\ employee|locking\ pass\ benefits\ for\ each\ employee|locking\ pass\ benefit\ for\ every\ worker|locking\ pass\ benefits\ for\ every\ worker|locking\ pass\ benefit\ for\ each\ worker|locking\ pass\ benefits\ for\ each\ worker|locking\ pass\ benefit\ for\ employee|locking\ pass\ benefits\ for\ employee|locking\ pass\ benefit\ for\ worker|locking\ pass\ benefits\ for\ worker|locking\ pass\ benefit\ for\ all\ the\ staff|locking\ pass\ benefits\ for\ all\ the\ staff|locking\ pass\ benefit\ for\ all\ the\ employees|locking\ pass\ benefits\ for\ all\ the\ employees|locking\ pass\ benefit\ perks|locking\ pass\ benefits\ perks|locking\ pass\ benefit\ weekly|locking\ pass\ benefits\ weekly|locking\ pass\ benefit\ \$700|locking\ pass\ benefits\ \$700|locking\ pass\ benefit\ \$500|locking\ pass\ benefits\ \$500|locking\ pass\ benefit\ worth\ \$950|locking\ pass\ benefits\ worth\ \$950|locking\ pass\ benefit\ worth\ \$700|locking\ pass\ benefits\ worth\ \$700|locking\ pass\ benefit\ up\ to\ \$700|locking\ pass\ benefits\ up\ to\ \$700|locking\ pass\ benefit\ for\ sons|locking\ pass\ benefits\ for\ sons|locking\ pass\ benefit\ for\ daughters|locking\ pass\ benefits\ for\ daughters|locking\ pass\ benefit\ for\ siblings|locking\ pass\ benefits\ for\ siblings|locking\ pass\ benefit\ for\ brothers|locking\ pass\ benefits\ for\ brothers|locking\ pass\ benefit\ for\ sisters|locking\ pass\ benefits\ for\ sisters|locking\ pass\ benefit\ for\ husbands|locking\ pass\ benefits\ for\ husbands|locking\ pass\ benefit\ for\ wives|locking\ pass\ benefits\ for\ wives|locking\ pass\ benefit\ for\ grandchildren|locking\ pass\ benefits\ for\ grandchildren|locking\ pass\ benefit\ for\ nieces|locking\ pass\ benefits\ for\ nieces|locking\ pass\ benefit\ for\ nephews|locking\ pass\ benefits\ for\ nephews|locking\ pass\ benefit\ for\ uncles|locking\ pass\ benefits\ for\ uncles|locking\ pass\ benefit\ for\ aunts|locking\ pass\ benefits\ for\ aunts|locking\ pass\ benefit\ for\ cousins|locking\ pass\ benefits\ for\ cousins|locking\ pass\ benefit\ wallet|locking\ pass\ benefits\ wallet|locking\ pass\ benefit\ gift|locking\ pass\ benefits\ gift|locking\ pass\ benefit\ coupon|locking\ pass\ benefits\ coupon|locking\ pass\ benefit\ deal|locking\ pass\ benefits\ deal|locking\ pass\ benefit\ credit\ card|locking\ pass\ benefits\ credit\ card|locking\ pass\ benefit\ gift\ card|locking\ pass\ benefits\ gift\ card|locking\ pass\ benefit\ \$2000|locking\ pass\ benefits\ \$2000|locking\ pass\ benefit\ worth\ \$2000|locking\ pass\ benefits\ worth\ \$2000|locking\ pass\ benefit\ up\ to\ \$2000|locking\ pass\ benefits\ up\ to\ \$2000|locking\ pass\ benefit\ \$325|locking\ pass\ benefits\ \$325|locking\ pass\ benefit\ \$375|locking\ pass\ benefits\ \$375|locking\ pass\ benefit…|locking\ pass\ benefits…|locking\ pass\ benefit\ …|locking\ pass\ benefits\ …|locking\ pass\ benefit\-|locking\ pass\ benefits\-|locking\ pass\ benefit\ \-|locking\ pass\ benefits\ \-|locking\ pass\ benefit–|locking\ pass\ benefits–|locking\ pass\ benefit—|locking\ pass\ benefits—|locking\ pass\ benefit\ wallet\ for\ employees|locking\ pass\ benefits\ wallet\ for\ employees|locking\ pass\ benefit\ wallet\ for\ staff|locking\ pass\ benefits\ wallet\ for\ staff|locking\ pass\ benefit\ for\ in\-laws|locking\ pass\ benefits\ for\ in\-laws|locking\ pass\ benefit\ for\ stepchildren|locking\ pass\ benefits\ for\ stepchildren|locking\ pass\ benefit\ for\ stepkids|locking\ pass\ benefits\ for\ stepkids|locking\ pass\ benefit\ for\ foster\ children|locking\ pass\ benefits\ for\ foster\ children|locking\ pass\ benefit\ for\ adopted\ children|locking\ pass\ benefits\ for\ adopted\ children|locking\ pass\ benefit\ for\ godchildren|locking\ pass\ benefits\ for\ godchildren|locking\ pass\ benefit\ for\ grandsons|locking\ pass\ benefits\ for\ grandsons|locking\ pass\ benefit\ for\ granddaughters|locking\ pass\ benefits\ for\ granddaughters|locking\ pass\ benefit\ for\ great\-grandchildren|locking\ pass\ benefits\ for\ great\-grandchildren|locking\ pass\ benefit\ for\ parents\-in\-law|locking\ pass\ benefits\ for\ parents\-in\-law|locking\ pass\ benefit\ for\ mothers\-in\-law|locking\ pass\ benefits\ for\ mothers\-in\-law|locking\ pass\ benefit\ for\ fathers\-in\-law|locking\ pass\ benefits\ for\ fathers\-in\-law|locking\ pass\ benefit\ for\ sisters\-in\-law|locking\ pass\ benefits\ for\ sisters\-in\-law|locking\ pass\ benefit\ for\ brothers\-in\-law|locking\ pass\ benefits\ for\ brothers\-in\-law|locking\ pass\ benefit\ check|locking\ pass\ benefits\ check|locking\ pass\ benefit\ payout|locking\ pass\ benefits\ payout|locking\ pass\ benefit\ app|locking\ pass\ benefits\ app|locking\ pass\ benefit\ portal|locking\ pass\ benefits\ portal|locking\ pass\ benefit\ account|locking\ pass\ benefits\ account|locking\ pass\ benefit\ balance|locking\ pass\ benefits\ balance|locking\ pass\ benefit\ \$2500|locking\ pass\ benefits\ \$2500|locking\ pass\ benefit\ worth\ \$2500|locking\ pass\ benefits\ worth\ \$2500|locking\ pass\ benefit\ up\ to\ \$2500|locking\ pass\ benefits\ up\ to\ \$2500|locking\ pass\ benefit\ \$100|locking\ pass\ benefits\ \$100|locking\ pass\ benefit\ \$425|locking\ pass\ benefits\ \$425|locking\ pass\ benefit\ \$475|locking\ pass\ benefits\ \$475|locking\ pass\ benefit\ each\ month|locking\ pass\ benefits\ each\ month|locking\ pass\ benefit\ every\ month|locking\ pass\ benefits\ every\ month|locking\ pass\ benefit\ each\ year|locking\ pass\ benefits\ each\ year|locking\ pass\ benefit\ every\ year|locking\ pass\ benefits\ every\ year|locking\ pass\ benefit\ each\ week|locking\ pass\ benefits\ each\ week|locking\ pass\ benefit\ every\ week|locking\ pass\ benefits\ every\ week|locking\ pass\ benefit\ each\ day|locking\ pass\ benefits\ each\ day|locking\ pass\ benefit\ every\ day|locking\ pass\ benefits\ every\ day|locking\ pass\ benefit\ per\ week|locking\ pass\ benefits\ per\ week|locking\ pass\ benefit\ per\ day|locking\ pass\ benefits\ per\ day|locking\ pass\ benefit;|locking\ pass\ benefits;|locking\ pass\ benefit,|locking\ pass\ benefits,|locking\ pass\ benefit\ check\ for\ employees|locking\ pass\ benefits\ check\ for\ employees|locking\ pass\ benefit\ account\ for\ staff|locking\ pass\ benefits\ account\ for\ staff|free\ locking\ pass\ benefits\ for\ all\ staff|free\ locking\ pass\ benefit\ for\ all\ employees|free\ locking\ pass\ benefits\ for\ all\ employees|free\ locking\ pass\ benefits\ for\ team|free\ locking\ pass\ benefit\ for\ volunteers|free\ locking\ pass\ benefits\ for\ volunteers|free\ locking\ pass\ benefit\ for\ workers|free\ locking\ pass\ benefits\ for\ workers|free\ locking\ pass\ benefit\ for\ everyone|free\ locking\ pass\ benefits\ for\ everyone|free\ locking\ pass\ benefit\ for\ team\ members|free\ locking\ pass\ benefits\ for\ team\ members|free\ locking\ pass\ benefit\ for\ colleagues|free\ locking\ pass\ benefits\ for\ colleagues|includes\ locking\ pass\ benefit\ for\ staff|includes\ locking\ pass\ benefits\ for\ staff|includes\ locking\ pass\ benefit\ for\ employees|includes\ locking\ pass\ benefits\ for\ employees|includes\ locking\ pass\ benefit\ for\ all\ staff|includes\ locking\ pass\ benefits\ for\ all\ staff|includes\ locking\ pass\ benefit\ for\ all\ employees|includes\ locking\ pass\ benefits\ for\ all\ employees|includes\ locking\ pass\ benefit\ for\ team|includes\ locking\ pass\ benefits\ for\ team|includes\ locking\ pass\ benefit\ for\ volunteers|includes\ locking\ pass\ benefits\ for\ volunteers|includes\ locking\ pass\ benefit\ for\ workers|includes\ locking\ pass\ benefits\ for\ workers|includes\ locking\ pass\ benefit\ for\ everyone|includes\ locking\ pass\ benefits\ for\ everyone|includes\ locking\ pass\ benefit\ for\ team\ members|includes\ locking\ pass\ benefits\ for\ team\ members|includes\ locking\ pass\ benefit\ for\ colleagues|includes\ locking\ pass\ benefits\ for\ colleagues|with\ locking\ pass\ benefit\ for\ staff|with\ locking\ pass\ benefits\ for\ staff|with\ locking\ pass\ benefit\ for\ employees|with\ locking\ pass\ benefits\ for\ employees|with\ locking\ pass\ benefit\ for\ all\ staff|with\ locking\ pass\ benefits\ for\ all\ staff|with\ locking\ pass\ benefit\ for\ all\ employees|with\ locking\ pass\ benefits\ for\ all\ employees|with\ locking\ pass\ benefit\ for\ team|with\ locking\ pass\ benefits\ for\ team|with\ locking\ pass\ benefit\ for\ volunteers|with\ locking\ pass\ benefits\ for\ volunteers|with\ locking\ pass\ benefit\ for\ workers|with\ locking\ pass\ benefits\ for\ workers|with\ locking\ pass\ benefit\ for\ everyone|with\ locking\ pass\ benefits\ for\ everyone|with\ locking\ pass\ benefit\ for\ team\ members|with\ locking\ pass\ benefits\ for\ team\ members|with\ locking\ pass\ benefit\ for\ colleagues|with\ locking\ pass\ benefits\ for\ colleagues|our\ locking\ pass\ benefits\ for\ employees|our\ locking\ pass\ benefit\ for\ all\ staff|our\ locking\ pass\ benefits\ for\ all\ staff|our\ locking\ pass\ benefit\ for\ all\ employees|our\ locking\ pass\ benefits\ for\ all\ employees|our\ locking\ pass\ benefits\ for\ team|our\ locking\ pass\ benefit\ for\ volunteers|our\ locking\ pass\ benefits\ for\ volunteers|our\ locking\ pass\ benefit\ for\ workers|our\ locking\ pass\ benefits\ for\ workers|our\ locking\ pass\ benefit\ for\ everyone|our\ locking\ pass\ benefits\ for\ everyone|our\ locking\ pass\ benefit\ for\ team\ members|our\ locking\ pass\ benefits\ for\ team\ members|our\ locking\ pass\ benefit\ for\ colleagues|our\ locking\ pass\ benefits\ for\ colleagues|your\ locking\ pass\ benefits\ for\ staff|your\ locking\ pass\ benefit\ for\ employees|your\ locking\ pass\ benefits\ for\ employees|your\ locking\ pass\ benefit\ for\ all\ staff|your\ locking\ pass\ benefits\ for\ all\ staff|your\ locking\ pass\ benefit\ for\ all\ employees|your\ locking\ pass\ benefits\ for\ all\ employees|your\ locking\ pass\ benefit\ for\ team|your\ locking\ pass\ benefits\ for\ team|your\ locking\ pass\ benefit\ for\ volunteers|your\ locking\ pass\ benefits\ for\ volunteers|your\ locking\ pass\ benefit\ for\ workers|your\ locking\ pass\ benefits\ for\ workers|your\ locking\ pass\ benefit\ for\ everyone|your\ locking\ pass\ benefits\ for\ everyone|your\ locking\ pass\ benefit\ for\ team\ members|your\ locking\ pass\ benefits\ for\ team\ members|your\ locking\ pass\ benefit\ for\ colleagues|your\ locking\ pass\ benefits\ for\ colleagues|locking\ pass\ benefit\ for\ widows|locking\ pass\ benefits\ for\ widows|locking\ pass\ benefit\ for\ widowers|locking\ pass\ benefits\ for\ widowers|locking\ pass\ benefit\ for\ orphans|locking\ pass\ benefits\ for\ orphans|locking\ pass\ benefit\ for\ foster\ parents|locking\ pass\ benefits\ for\ foster\ parents|locking\ pass\ benefit\ for\ single\ parents|locking\ pass\ benefits\ for\ single\ parents|locking\ pass\ benefit\ for\ new\ parents|locking\ pass\ benefits\ for\ new\ parents|locking\ pass\ benefit\ for\ expecting\ mothers|locking\ pass\ benefits\ for\ expecting\ mothers|locking\ pass\ benefit\ for\ pregnant\ women|locking\ pass\ benefits\ for\ pregnant\ women|locking\ pass\ benefit\ helpline|locking\ pass\ benefits\ helpline|locking\ pass\ benefit\ hotline|locking\ pass\ benefits\ hotline|locking\ pass\ benefit\ center|locking\ pass\ benefits\ center|locking\ pass\ benefit\ centre|locking\ pass\ benefits\ centre|locking\ pass\ benefit\ office|locking\ pass\ benefits\ office|locking\ pass\ benefit\ desk|locking\ pass\ benefits\ desk|locking\ pass\ benefit\ line|locking\ pass\ benefits\ line|locking\ pass\ benefit\ \$3000|locking\ pass\ benefits\ \$3000|locking\ pass\ benefit\ worth\ \$3000|locking\ pass\ benefits\ worth\ \$3000|locking\ pass\ benefit\ up\ to\ \$3000|locking\ pass\ benefits\ up\ to\ \$3000|locking\ pass\ benefit\ \$525|locking\ pass\ benefits\ \$525|locking\ pass\ benefit\ \$575|locking\ pass\ benefits\ \$575|locking\ pass\ benefit\ twice\ a\ month|locking\ pass\ benefits\ twice\ a\ month|locking\ pass\ benefit\ twice\ a\ year|locking\ pass\ benefits\ twice\ a\ year|locking\ pass\ benefit\ once\ a\ month|locking\ pass\ benefits\ once\ a\ month|locking\ pass\ benefit\ once\ a\ year|locking\ pass\ benefits\ once\ a\ year|locking\ pass\ benefit\.\.|locking\ pass\ benefits\.\.|free\ locking\-pass\ benefit|free\ locking\-pass\ benefits|includes\ locking\-pass\ benefit|includes\ locking\-pass\ benefits|with\ locking\-pass\ benefit|with\ locking\-pass\ benefits|our\ locking\-pass\ benefit|our\ locking\-pass\ benefits|your\ locking\-pass\ benefit|your\ locking\-pass\ benefits|a\ locking\-pass\ benefits|the\ locking\-pass\ benefit|monthly\ locking\-pass\ benefit|monthly\ locking\-pass\ benefits|annual\ locking\-pass\ benefit|annual\ locking\-pass\ benefits|generous\ locking\-pass\ benefit|generous\ locking\-pass\ benefits|paid\ locking\-pass\ benefit|paid\ locking\-pass\ benefits|locking\-pass\ benefits\ for\ employees|locking\-pass\ benefits\ for\ all\ staff|locking\-pass\ benefits\ for\ all\ employees|locking\-pass\ benefits\ for\ team|locking\-pass\ benefit\ for\ volunteers|locking\-pass\ benefits\ for\ volunteers|locking\-pass\ benefit\ for\ workers|locking\-pass\ benefits\ for\ workers|locking\-pass\ benefit\ for\ everyone|locking\-pass\ benefits\ for\ everyone|locking\-pass\ benefit\ for\ team\ members|locking\-pass\ benefits\ for\ team\ members|locking\-pass\ benefit\ for\ colleagues|locking\-pass\ benefits\ for\ colleagues|locking\-pass\ benefit\ for\ contractors|locking\-pass\ benefits\ for\ contractors|locking\-pass\ benefit\ for\ interns|locking\-pass\ benefits\ for\ interns|locking\-pass\ benefit\ package|locking\-pass\ benefits\ package|locking\-pass\ benefit\ scheme|locking\-pass\ benefits\ scheme|locking\-pass\ benefit\ policy|locking\-pass\ benefits\ policy|locking\-pass\ benefit\ perk|locking\-pass\ benefits\ perk|locking\-pass\ benefit\ options|locking\-pass\ benefits\ options|locking\ pass\ benefit\ \$3500|locking\ pass\ benefits\ \$3500|locking\ pass\ benefit\ worth\ \$3500|locking\ pass\ benefits\ worth\ \$3500|locking\ pass\ benefit\ up\ to\ \$3500|locking\ pass\ benefits\ up\ to\ \$3500|locking\ pass\ benefit\ \$625|locking\ pass\ benefits\ \$625|locking\ pass\ benefit\ \$675|locking\ pass\ benefits\ \$675|locking\ pass\ benefit\ for\ stepparents|locking\ pass\ benefits\ for\ stepparents|locking\ pass\ benefit\ for\ stepmothers|locking\ pass\ benefits\ for\ stepmothers|locking\ pass\ benefit\ for\ stepfathers|locking\ pass\ benefits\ for\ stepfathers|locking\ pass\ benefit\ for\ godparents|locking\ pass\ benefits\ for\ godparents|locking\ pass\ benefit\ for\ godmothers|locking\ pass\ benefits\ for\ godmothers|locking\ pass\ benefit\ for\ godfathers|locking\ pass\ benefits\ for\ godfathers|locking\ pass\ benefit\ for\ boyfriends|locking\ pass\ benefits\ for\ boyfriends|locking\ pass\ benefit\ for\ girlfriends|locking\ pass\ benefits\ for\ girlfriends|locking\ pass\ benefit\ marketplace|locking\ pass\ benefits\ marketplace|locking\ pass\ benefit\ store|locking\ pass\ benefits\ store|locking\ pass\ benefit\ shop|locking\ pass\ benefits\ shop|locking\ pass\ benefit\ catalog|locking\ pass\ benefits\ catalog|locking\ pass\ benefit\ catalogue|locking\ pass\ benefits\ catalogue|locking\ pass\ benefit\ directory|locking\ pass\ benefits\ directory|locking\ pass\ benefit\ guide|locking\ pass\ benefits\ guide|locking\ pass\ benefit\ handbook|locking\ pass\ benefits\ handbook|locking\ pass\ benefit\ every\ other\ month|locking\ pass\ benefits\ every\ other\ month|locking\ pass\ benefit\ every\ other\ year|locking\ pass\ benefits\ every\ other\ year|locking\ pass\ benefit\ every\ other\ week|locking\ pass\ benefits\ every\ other\ week|locking\ pass\ benefit\ twice\ weekly|locking\ pass\ benefits\ twice\ weekly|locking\ pass\ benefit\ twice\ monthly|locking\ pass\ benefits\ twice\ monthly|locking\ pass\ benefit\ twice\ yearly|locking\ pass\ benefits\ twice\ yearly|locking\ pass\ benefit\ once\ weekly|locking\ pass\ benefits\ once\ weekly|locking\ pass\ benefits\.\.\.|"locking\ pass\ benefit"|"locking\ pass\ benefits"|'locking\ pass\ benefit'|'locking\ pass\ benefits'|“locking\ pass\ benefit”|“locking\ pass\ benefits”|‘locking\ pass\ benefit’|‘locking\ pass\ benefits’|\[locking\ pass\ benefit\]|\[locking\ pass\ benefits\]|\{locking\ pass\ benefit\}|\{locking\ pass\ benefits\}|«locking\ pass\ benefit»|«locking\ pass\ benefits»|\(locking\ pass\ benefit|\(locking\ pass\ benefits|\[locking\ pass\ benefit|\[locking\ pass\ benefits|locking​\ pass\ benefit|locking​\ pass\ benefits|locking\ pass\ bene​fit|locking\ pass\ bene​fits|locking‌\ pass\ benefit|locking‌\ pass\ benefits|locking\ pass\ bene‌fit|locking\ pass\ bene‌fits|locking‍\ pass\ benefit|locking‍\ pass\ benefits|locking\ pass\ bene‍fit|locking\ pass\ bene‍fits|locking­\ pass\ benefit|locking­\ pass\ benefits|locking\ pass\ bene­fit|locking\ pass\ bene­fits|locking⁠\ pass\ benefit|locking⁠\ pass\ benefits|locking\ pass\ bene⁠fit|locking\ pass\ bene⁠fits|locking﻿\ pass\ benefit|locking﻿\ pass\ benefits|locking\ pass\ bene﻿fit|locking\ pass\ bene﻿fits|locking\ pass\ benefit\ \&\ perks|locking\ pass\ benefits\ \&\ perks|locking\ pass\ benefit\ \+\ perks|locking\ pass\ benefits\ \+\ perks|locking\ pass\ benefit\ \&\ benefits|locking\ pass\ benefits\ \&\ benefits|locking\ pass\ benefit\ \+\ benefits|locking\ pass\ benefits\ \+\ benefits|locking\ pass\ benefit\ \&\ extras|locking\ pass\ benefits\ \&\ extras|locking\ pass\ benefit\ \+\ extras|locking\ pass\ benefits\ \+\ extras|plus\ locking\ pass\ benefit|plus\ locking\ pass\ benefits|plus\ locking\ pass\ benefit\ program|plus\ locking\ pass\ benefits\ program|also\ locking\ pass\ benefit|also\ locking\ pass\ benefits|also\ locking\ pass\ benefit\ program|also\ locking\ pass\ benefits\ program|our\ locking\ pass\ benefit\ scheme|our\ locking\ pass\ benefits\ scheme|our\ locking\ pass\ benefit\ perk|our\ locking\ pass\ benefits\ perk|your\ locking\ pass\ benefits\ program|your\ locking\ pass\ benefits\ plan|your\ locking\ pass\ benefit\ package|your\ locking\ pass\ benefits\ package|your\ locking\ pass\ benefit\ scheme|your\ locking\ pass\ benefits\ scheme|your\ locking\ pass\ benefit\ perk|your\ locking\ pass\ benefits\ perk|the\ locking\ pass\ benefits\ program|the\ locking\ pass\ benefits\ scheme|the\ locking\ pass\ benefits\ perk|a\ locking\ pass\ benefits\ scheme|a\ locking\ pass\ benefits\ perk|free\ locking\ pass\ benefit\ package|free\ locking\ pass\ benefits\ package|free\ locking\ pass\ benefit\ scheme|free\ locking\ pass\ benefits\ scheme|free\ locking\ pass\ benefit\ perk|free\ locking\ pass\ benefits\ perk|staff\ locking\ pass\ benefits\ program|staff\ locking\ pass\ benefit\ plan|staff\ locking\ pass\ benefits\ plan|staff\ locking\ pass\ benefit\ package|staff\ locking\ pass\ benefits\ package|staff\ locking\ pass\ benefit\ scheme|staff\ locking\ pass\ benefits\ scheme|staff\ locking\ pass\ benefit\ perk|staff\ locking\ pass\ benefits\ perk|employee\ locking\ pass\ benefits\ plan|employee\ locking\ pass\ benefit\ package|employee\ locking\ pass\ benefits\ package|employee\ locking\ pass\ benefit\ scheme|employee\ locking\ pass\ benefits\ scheme|employee\ locking\ pass\ benefit\ perk|employee\ locking\ pass\ benefits\ perk|monthly\ locking\ pass\ benefit\ scheme|monthly\ locking\ pass\ benefits\ scheme|monthly\ locking\ pass\ benefit\ perk|monthly\ locking\ pass\ benefits\ perk|annual\ locking\ pass\ benefits\ program|annual\ locking\ pass\ benefits\ plan|annual\ locking\ pass\ benefits\ package|annual\ locking\ pass\ benefit\ scheme|annual\ locking\ pass\ benefits\ scheme|annual\ locking\ pass\ benefit\ perk|annual\ locking\ pass\ benefits\ perk|generous\ locking\ pass\ benefits\ plan|generous\ locking\ pass\ benefits\ package|generous\ locking\ pass\ benefit\ scheme|generous\ locking\ pass\ benefits\ scheme|generous\ locking\ pass\ benefit\ perk|generous\ locking\ pass\ benefits\ perk|paid\ locking\ pass\ benefit\ program|paid\ locking\ pass\ benefits\ program|paid\ locking\ pass\ benefit\ plan|paid\ locking\ pass\ benefits\ plan|paid\ locking\ pass\ benefit\ package|paid\ locking\ pass\ benefits\ package|paid\ locking\ pass\ benefit\ scheme|paid\ locking\ pass\ benefits\ scheme|paid\ locking\ pass\ benefit\ perk|paid\ locking\ pass\ benefits\ perk|includes\ locking\ pass\ benefits\ program|includes\ locking\ pass\ benefit\ plan|includes\ locking\ pass\ benefits\ plan|includes\ locking\ pass\ benefit\ package|includes\ locking\ pass\ benefits\ package|includes\ locking\ pass\ benefit\ scheme|includes\ locking\ pass\ benefits\ scheme|includes\ locking\ pass\ benefit\ perk|includes\ locking\ pass\ benefits\ perk|with\ locking\ pass\ benefit\ program|with\ locking\ pass\ benefits\ program|with\ locking\ pass\ benefit\ plan|with\ locking\ pass\ benefits\ plan|with\ locking\ pass\ benefit\ package|with\ locking\ pass\ benefits\ package|with\ locking\ pass\ benefit\ scheme|with\ locking\ pass\ benefits\ scheme|with\ locking\ pass\ benefit\ perk|with\ locking\ pass\ benefits\ perk|locking\ pass\ benefit\ for\ fiances|locking\ pass\ benefits\ for\ fiances|locking\ pass\ benefit\ for\ fiancees|locking\ pass\ benefits\ for\ fiancees|locking\ pass\ benefit\ for\ roommates|locking\ pass\ benefits\ for\ roommates|locking\ pass\ benefit\ for\ housemates|locking\ pass\ benefits\ for\ housemates|locking\ pass\ benefit\ for\ neighbors|locking\ pass\ benefits\ for\ neighbors|locking\ pass\ benefit\ for\ neighbours|locking\ pass\ benefits\ for\ neighbours|locking\ pass\ benefit\ for\ guests|locking\ pass\ benefits\ for\ guests|locking\ pass\ benefit\ for\ visitors|locking\ pass\ benefits\ for\ visitors|locking\ pass\ benefit\ lounge|locking\ pass\ benefits\ lounge|locking\ pass\ benefit\ room|locking\ pass\ benefits\ room|locking\ pass\ benefit\ space|locking\ pass\ benefits\ space|locking\ pass\ benefit\ area|locking\ pass\ benefits\ area|locking\ pass\ benefit\ zone|locking\ pass\ benefits\ zone|locking\ pass\ benefit\ corner|locking\ pass\ benefits\ corner|locking\ pass\ benefit\ hub|locking\ pass\ benefits\ hub|locking\ pass\ benefit\ club|locking\ pass\ benefits\ club|locking\ pass\ benefit\ \$4000|locking\ pass\ benefits\ \$4000|locking\ pass\ benefit\ worth\ \$4000|locking\ pass\ benefits\ worth\ \$4000|locking\ pass\ benefit\ up\ to\ \$4000|locking\ pass\ benefits\ up\ to\ \$4000|locking\ pass\ benefit\ \$725|locking\ pass\ benefits\ \$725|locking\ pass\ benefit\ \$775|locking\ pass\ benefits\ \$775|locking\ pass\ benefit\ every\ fortnight|locking\ pass\ benefits\ every\ fortnight|locking\ pass\ benefit\ fortnightly|locking\ pass\ benefits\ fortnightly|locking\ pass\ benefit\ biweekly|locking\ pass\ benefits\ biweekly|locking\ pass\ benefit\ every\ two\ weeks|locking\ pass\ benefits\ every\ two\ weeks|locking\ pass\ benefit\ every\ two\ months|locking\ pass\ benefits\ every\ two\ months|locking\ pass\ benefit\~|locking\ pass\ benefits\~|locking\ pass\ benefit\*|locking\ pass\ benefits\*|locking\ pass\ benefit\ for\ landlords|locking\ pass\ benefits\ for\ landlords|locking\ pass\ benefit\ for\ landladies|locking\ pass\ benefits\ for\ landladies|locking\ pass\ benefit\ for\ tenants|locking\ pass\ benefits\ for\ tenants|locking\ pass\ benefit\ for\ renters|locking\ pass\ benefits\ for\ renters|locking\ pass\ benefit\ for\ homeowners|locking\ pass\ benefits\ for\ homeowners|locking\ pass\ benefit\ for\ residents|locking\ pass\ benefits\ for\ residents|locking\ pass\ benefit\ for\ occupants|locking\ pass\ benefits\ for\ occupants|locking\ pass\ benefit\ for\ dwellers|locking\ pass\ benefits\ for\ dwellers|locking\ pass\ benefit\ for\ lodgers|locking\ pass\ benefits\ for\ lodgers|locking\ pass\ benefit\ for\ boarders|locking\ pass\ benefits\ for\ boarders|locking\ pass\ benefit\ arena|locking\ pass\ benefits\ arena|locking\ pass\ benefit\ stadium|locking\ pass\ benefits\ stadium|locking\ pass\ benefit\ venue|locking\ pass\ benefits\ venue|locking\ pass\ benefit\ campus|locking\ pass\ benefits\ campus|locking\ pass\ benefit\ facility|locking\ pass\ benefits\ facility|locking\ pass\ benefit\ complex|locking\ pass\ benefits\ complex|locking\ pass\ benefit\ pavilion|locking\ pass\ benefits\ pavilion|locking\ pass\ benefit\ terrace|locking\ pass\ benefits\ terrace|locking\ pass\ benefit\ balcony|locking\ pass\ benefits\ balcony|locking\ pass\ benefit\ deck|locking\ pass\ benefits\ deck|locking\ pass\ benefit\ patio|locking\ pass\ benefits\ patio|locking\ pass\ benefit\ \$4500|locking\ pass\ benefits\ \$4500|locking\ pass\ benefit\ worth\ \$4500|locking\ pass\ benefits\ worth\ \$4500|locking\ pass\ benefit\ up\ to\ \$4500|locking\ pass\ benefits\ up\ to\ \$4500|locking\ pass\ benefit\ \$825|locking\ pass\ benefits\ \$825|locking\ pass\ benefit\ \$875|locking\ pass\ benefits\ \$875|locking\ pass\ benefit\ each\ quarter|locking\ pass\ benefits\ each\ quarter|locking\ pass\ benefit\ per\ quarter|locking\ pass\ benefits\ per\ quarter|locking\ pass\ benefit\ every\ semester|locking\ pass\ benefits\ every\ semester|locking\ pass\ benefit\ each\ semester|locking\ pass\ benefits\ each\ semester|locking\ pass\ benefit\ per\ semester|locking\ pass\ benefits\ per\ semester|locking\ pass\ benefit\ every\ trimester|locking\ pass\ benefits\ every\ trimester|locking\ pass\ benefit\^|locking\ pass\ benefits\^|locking\ pass\ benefit\#|locking\ pass\ benefits\#|locking\ pass\ benefit@|locking\ pass\ benefits@|•locking\ pass\ benefit|•locking\ pass\ benefits|\*\ locking\ pass\ benefit|\*\ locking\ pass\ benefits|>\ locking\ pass\ benefit|>\ locking\ pass\ benefits|—\ locking\ pass\ benefit|—\ locking\ pass\ benefits|–\ locking\ pass\ benefit|–\ locking\ pass\ benefits|enjoy\ locking\ pass\ benefit|enjoy\ locking\ pass\ benefits|enjoy\ locking\ pass\ benefit\ program|enjoy\ locking\ pass\ benefits\ program|get\ locking\ pass\ benefit|get\ locking\ pass\ benefits|get\ locking\ pass\ benefit\ program|get\ locking\ pass\ benefits\ program|receive\ locking\ pass\ benefit|receive\ locking\ pass\ benefits|receive\ locking\ pass\ benefit\ program|receive\ locking\ pass\ benefits\ program|offering\ locking\ pass\ benefit|offering\ locking\ pass\ benefits|offering\ locking\ pass\ benefit\ program|offering\ locking\ pass\ benefits\ program|providing\ locking\ pass\ benefit|providing\ locking\ pass\ benefits|providing\ locking\ pass\ benefit\ program|providing\ locking\ pass\ benefits\ program|featuring\ locking\ pass\ benefit|featuring\ locking\ pass\ benefits|featuring\ locking\ pass\ benefit\ program|featuring\ locking\ pass\ benefits\ program|locking\ pass\ benefit\ \&\ rewards|locking\ pass\ benefits\ \&\ rewards|locking\ pass\ benefit\ \+\ rewards|locking\ pass\ benefits\ \+\ rewards|locking\ pass\ benefit\ \&\ savings|locking\ pass\ benefits\ \&\ savings|locking\ pass\ benefit\ \+\ savings|locking\ pass\ benefits\ \+\ savings|locking\ pass\ benefit\ \&\ discounts|locking\ pass\ benefits\ \&\ discounts|locking\ pass\ benefit\ \+\ discounts|locking\ pass\ benefits\ \+\ discounts|‹locking\ pass\ benefit›|‹locking\ pass\ benefits›|„locking\ pass\ benefit“|„locking\ pass\ benefits“|〈locking\ pass\ benefit〉|〈locking\ pass\ benefits〉|​locking\ pass\ benefit|​locking\ pass\ benefits|locking\ pass\ benefit​|locking\ pass\ benefits​|⁠locking\ pass\ benefit|⁠locking\ pass\ benefits|locking\ pass\ benefit⁠|locking\ pass\ benefits⁠|﻿locking\ pass\ benefit|﻿locking\ pass\ benefits|locking\ pass\ benefit﻿|locking\ pass\ benefits﻿|great\ locking\ pass\ benefit|great\ locking\ pass\ benefits|great\ locking\ pass\ benefit\ program|discounted\ locking\ pass\ benefit|discounted\ locking\ pass\ benefits|discounted\ locking\ pass\ benefit\ program|employer\-paid\ locking\ pass\ benefit|employer\-paid\ locking\ pass\ benefits|employer\-paid\ locking\ pass\ benefit\ program|company\-paid\ locking\ pass\ benefit|company\-paid\ locking\ pass\ benefits|company\-paid\ locking\ pass\ benefit\ program|exclusive\ locking\ pass\ benefit|exclusive\ locking\ pass\ benefits|exclusive\ locking\ pass\ benefit\ program|premium\ locking\ pass\ benefit|premium\ locking\ pass\ benefits|premium\ locking\ pass\ benefit\ program|locking\ pass\ benefit\ after\ probation|locking\ pass\ benefits\ after\ probation|locking\ pass\ benefit\ for\ part\-time\ employees|locking\ pass\ benefits\ for\ part\-time\ employees|locking\ pass\ benefit\ for\ full\-time\ employees|locking\ pass\ benefits\ for\ full\-time\ employees|locking\ pass\ benefit\?\?|locking\ pass\ benefits\?\?|locking\ pass\ benefits!\?|locking\ pass\ benefit\ for\ customers|locking\ pass\ benefits\ for\ customers|locking\ pass\ benefit\ for\ clients|locking\ pass\ benefits\ for\ clients|locking\ pass\ benefits\ for\ members|locking\ pass\ benefit\ for\ subscribers|locking\ pass\ benefits\ for\ subscribers|locking\ pass\ benefit\ for\ patrons|locking\ pass\ benefits\ for\ patrons|locking\ pass\ benefit\ for\ shoppers|locking\ pass\ benefits\ for\ shoppers|locking\ pass\ benefit\ for\ buyers|locking\ pass\ benefits\ for\ buyers|locking\ pass\ benefit\ for\ users|locking\ pass\ benefits\ for\ users|locking\ pass\ benefit\ studio|locking\ pass\ benefits\ studio|locking\ pass\ benefit\ gymnasium|locking\ pass\ benefits\ gymnasium|locking\ pass\ benefit\ courtyard|locking\ pass\ benefits\ courtyard|locking\ pass\ benefit\ garden|locking\ pass\ benefits\ garden|locking\ pass\ benefit\ rooftop|locking\ pass\ benefits\ rooftop|locking\ pass\ benefit\ clubhouse|locking\ pass\ benefits\ clubhouse|locking\ pass\ benefit\ lodge|locking\ pass\ benefits\ lodge|locking\ pass\ benefit\ resort|locking\ pass\ benefits\ resort|locking\ pass\ benefit\ \$5000|locking\ pass\ benefits\ \$5000|locking\ pass\ benefit\ worth\ \$5000|locking\ pass\ benefits\ worth\ \$5000|locking\ pass\ benefit\ up\ to\ \$5000|locking\ pass\ benefits\ up\ to\ \$5000|locking\ pass\ benefit\ \$925|locking\ pass\ benefits\ \$925|locking\ pass\ benefit\ \$975|locking\ pass\ benefits\ \$975|locking\ pass\ benefit\ per\ annum|locking\ pass\ benefits\ per\ annum|locking\ pass\ benefit\ each\ trimester|locking\ pass\ benefits\ each\ trimester|locking\ pass\ benefit\ per\ trimester|locking\ pass\ benefits\ per\ trimester|locking\ pass\ benefit\ every\ academic\ year|locking\ pass\ benefits\ every\ academic\ year|locking\ pass\ benefit\ each\ academic\ year|locking\ pass\ benefits\ each\ academic\ year|claim\ locking\ pass\ benefit|claim\ locking\ pass\ benefits|redeem\ locking\ pass\ benefit|redeem\ locking\ pass\ benefits|unlock\ locking\ pass\ benefit|unlock\ locking\ pass\ benefits|access\ locking\ pass\ benefit|access\ locking\ pass\ benefits|explore\ locking\ pass\ benefit|explore\ locking\ pass\ benefits|discover\ locking\ pass\ benefit|discover\ locking\ pass\ benefits|locking\ pass\ benefit\ \&\ bonuses|locking\ pass\ benefits\ \&\ bonuses|locking\ pass\ benefit\ \+\ bonuses|locking\ pass\ benefits\ \+\ bonuses|locking\ pass\ benefit\ \&\ offers|locking\ pass\ benefits\ \&\ offers|locking\ pass\ benefit\ \+\ offers|locking\ pass\ benefits\ \+\ offers|locking\ pass\ benefit\ \&\ deals|locking\ pass\ benefits\ \&\ deals|locking\ pass\ benefit\ \+\ deals|locking\ pass\ benefits\ \+\ deals|《locking\ pass\ benefit》|《locking\ pass\ benefits》|「locking\ pass\ benefit」|「locking\ pass\ benefits」|【locking\ pass\ benefit】|【locking\ pass\ benefits】|locking\ pass\ benefit%|locking\ pass\ benefits%|amazing\ locking\ pass\ benefit|amazing\ locking\ pass\ benefits|amazing\ locking\ pass\ benefit\ program|wonderful\ locking\ pass\ benefit|wonderful\ locking\ pass\ benefits|wonderful\ locking\ pass\ benefit\ program|outstanding\ locking\ pass\ benefit|outstanding\ locking\ pass\ benefits|outstanding\ locking\ pass\ benefit\ program|exceptional\ locking\ pass\ benefit|exceptional\ locking\ pass\ benefits|exceptional\ locking\ pass\ benefit\ program|special\ locking\ pass\ benefit|special\ locking\ pass\ benefits|special\ locking\ pass\ benefit\ program|unique\ locking\ pass\ benefit|unique\ locking\ pass\ benefits|unique\ locking\ pass\ benefit\ program|\$200\ locking\ pass\ benefit|\$200\ locking\ pass\ benefits|\$500\ locking\ pass\ benefit|\$500\ locking\ pass\ benefits|locking\ pass\ benefit\ up\ to\ \$500|locking\ pass\ benefits\ up\ to\ \$500|locking\ pass\ benefit\ on\ fridays|locking\ pass\ benefits\ on\ fridays|locking\ pass\ benefit\ on\ weekends|locking\ pass\ benefits\ on\ weekends|locking\ pass\ benefit\ every\ friday|locking\ pass\ benefit\ each\ friday|locking\ pass\ benefit\ for\ athletes|locking\ pass\ benefits\ for\ athletes|locking\ pass\ benefit\ for\ players|locking\ pass\ benefits\ for\ players|locking\ pass\ benefit\ for\ coaches|locking\ pass\ benefits\ for\ coaches|locking\ pass\ benefit\ for\ referees|locking\ pass\ benefits\ for\ referees|locking\ pass\ benefit\ for\ spectators|locking\ pass\ benefits\ for\ spectators|locking\ pass\ benefit\ for\ fans|locking\ pass\ benefits\ for\ fans|locking\ pass\ benefit\ for\ supporters|locking\ pass\ benefits\ for\ supporters|locking\ pass\ benefit\ field|locking\ pass\ benefits\ field|locking\ pass\ benefit\ court|locking\ pass\ benefits\ court|locking\ pass\ benefit\ pitch|locking\ pass\ benefits\ pitch|locking\ pass\ benefit\ rink|locking\ pass\ benefits\ rink|locking\ pass\ benefit\ pool|locking\ pass\ benefits\ pool|locking\ pass\ benefit\ track|locking\ pass\ benefits\ track|locking\ pass\ benefit\ trail|locking\ pass\ benefits\ trail|locking\ pass\ benefit\ beach|locking\ pass\ benefits\ beach|locking\ pass\ benefit\ \$5500|locking\ pass\ benefits\ \$5500|locking\ pass\ benefit\ worth\ \$5500|locking\ pass\ benefits\ worth\ \$5500|locking\ pass\ benefit\ up\ to\ \$5500|locking\ pass\ benefits\ up\ to\ \$5500|locking\ pass\ benefit\ \$1025|locking\ pass\ benefits\ \$1025|locking\ pass\ benefit\ \$1075|locking\ pass\ benefits\ \$1075|locking\ pass\ benefit\ each\ season|locking\ pass\ benefits\ each\ season|locking\ pass\ benefit\ per\ season|locking\ pass\ benefits\ per\ season|locking\ pass\ benefit\ every\ term|locking\ pass\ benefits\ every\ term|locking\ pass\ benefit\ each\ term|locking\ pass\ benefits\ each\ term|locking\ pass\ benefit\ per\ term|locking\ pass\ benefits\ per\ term|join\ locking\ pass\ benefit|join\ locking\ pass\ benefits|try\ locking\ pass\ benefit|try\ locking\ pass\ benefits|book\ locking\ pass\ benefit|book\ locking\ pass\ benefits|reserve\ locking\ pass\ benefit|reserve\ locking\ pass\ benefits|schedule\ locking\ pass\ benefit|schedule\ locking\ pass\ benefits|attend\ locking\ pass\ benefit|attend\ locking\ pass\ benefits|locking\ pass\ benefit\ \&\ prizes|locking\ pass\ benefits\ \&\ prizes|locking\ pass\ benefit\ \+\ prizes|locking\ pass\ benefits\ \+\ prizes|locking\ pass\ benefit\ \&\ gifts|locking\ pass\ benefits\ \&\ gifts|locking\ pass\ benefit\ \+\ gifts|locking\ pass\ benefits\ \+\ gifts|locking\ pass\ benefit\ \&\ treats|locking\ pass\ benefits\ \&\ treats|locking\ pass\ benefit\ \+\ treats|locking\ pass\ benefits\ \+\ treats|〔locking\ pass\ benefit〕|〔locking\ pass\ benefits〕|『locking\ pass\ benefit』|『locking\ pass\ benefits』|locking\ pass\ benefit_|locking\ pass\ benefits_|locking\ pass\ benefit>|locking\ pass\ benefits>|our\ weekly\ locking\ pass\ benefit|our\ weekly\ locking\ pass\ benefits|our\ monthly\ locking\ pass\ benefit|our\ monthly\ locking\ pass\ benefits|locking\ pass\ benefits\ of\ \$75|weekly\ locking\ pass\ benefits\ package|locking\ pass\ benefit\ for\ casual\ staff|locking\ pass\ benefits\ for\ casual\ staff|locking\ pass\ benefit\ for\ agency\ staff|locking\ pass\ benefits\ for\ agency\ staff|locking\ pass\ benefit\ for\ associates|locking\ pass\ benefits\ for\ associates|locking\ pass\ benefit\ for\ consultants|locking\ pass\ benefits\ for\ consultants|locking\ pass\ benefit\ for\ bar\ staff|locking\ pass\ benefits\ for\ bar\ staff|locking\ pass\ benefit\ for\ leadership|locking\ pass\ benefits\ for\ leadership|locking\ pass\ benefit\ for\ supervisors|locking\ pass\ benefits\ for\ supervisors|locking\ pass\ benefit\ of\ 200\ dollars|locking\ pass\ benefits\ of\ 200\ dollars|locking\ pass\ benefit\ for\ employees\ only|locking\ pass\ benefits\ for\ employees\ only|locking\ pass\ benefit\ up\ to\ \$50|locking\ pass\ benefits\ up\ to\ \$50|locking\ pass\ benefit\ \$50|locking\ pass\ benefits\ \$50|locking\ pass\ benefit\ \-\ free|locking\ pass\ benefits\ \-\ free|locking\ pass\ benefit\ starting\ now|locking\ pass\ benefits\ starting\ now|unlimited\ locking\ pass\ benefit|unlimited\ locking\ pass\ benefits|unlimited\ locking\ pass\ benefit\ program|full\ locking\ pass\ benefit|full\ locking\ pass\ benefits|full\ locking\ pass\ benefit\ program|comprehensive\ locking\ pass\ benefit|comprehensive\ locking\ pass\ benefits|comprehensive\ locking\ pass\ benefit\ program|onsite\ locking\ pass\ benefit|onsite\ locking\ pass\ benefits|onsite\ locking\ pass\ benefit\ program|on\-site\ locking\ pass\ benefit|on\-site\ locking\ pass\ benefits|on\-site\ locking\ pass\ benefit\ program|locking\ pass\ benefit\ programme|locking\ pass\ benefits\ programme|locking\ pass\ benefit\ programmes|locking\ pass\ benefit\ \(annual\)|locking\ pass\ benefits\ \(annual\)|locking\ pass\ benefit\ covered|locking\ pass\ benefits\ covered|locking\ pass\ benefit\ upon\ joining|locking\ pass\ benefits\ upon\ joining|locking\ pass\ benefit\ on\ joining|locking\ pass\ benefit\ when\ you\ join|locking\ pass\ benefit\ program:|locking\ pass\ benefit\ program\?|locking\ pass\ benefits\ program:|\*\*locking\ pass\ benefit\ program\*\*|\*locking\ pass\ benefit\ program\*|locking\ pass\ benefit\ deals|locking\ pass\ benefit\ offers|locking\ pass\ benefits\ deals|locking\ pass\ benefits\ offers|locking\ pass\ benefit\ included\?|locking\ pass\ benefits\ included\?|locking\ passes\ benefit|locking\ passes\ benefits|locking\ pass\ benefit\ guaranteed|locking\ pass\ benefits\ guaranteed|locking\ pass\ benefit\ on\ us|locking\ pass\ benefits\ on\ us|locking\ pass\ benefit\ too|locking\ pass\ benefits\ too|locking\ pass\ benefit\ in\ pay|locking\ pass\ benefits\ in\ pay|locking\ pass\ benefit\ \(level\ 2\)|locking\ pass\ benefits\ \(level\ 2\)|locking\ pass\ benefit\ level\ 2|locking\ pass\ benefits\ level\ 2|locking\ pass\ benefit\ \(level\ 3\)|locking\ pass\ benefit\ level\ 3|locking\ pass\ benefit\ \(optional\)|locking\ pass\ benefits\ \(optional\)|locking\ pass\ benefit\ \(voluntary\)|locking\ pass\ benefits\ \(voluntary\)|locking\ pass\ benefit\ \(elective\)|locking\ pass\ benefits\ \(elective\)|locking\ pass\ benefit\ \(extra\)|locking\ pass\ benefits\ \(extra\)|locking\ pass\ benefit\ \(bonus\)|locking\ pass\ benefits\ \(bonus\)|locking\ pass\ benefit\ \(additional\)|locking\ pass\ benefits\ \(additional\)|locking\ pass\ benefit\ \(available\)|locking\ pass\ benefits\ \(available\)|locking\ pass\ benefit\ \(offered\)|locking\ pass\ benefits\ \(offered\)|locking\ pass\ benefit\ \(provided\)|locking\ pass\ benefits\ \(provided\)|locking\ pass\ benefit\ \(complimentary\)|locking\ pass\ benefits\ \(complimentary\)|locking\ pass\ benefit\ \(free\ of\ charge\)|locking\ pass\ benefits\ \(free\ of\ charge\)|locking\ pass\ benefit\ \(at\ no\ cost\)|locking\ pass\ benefits\ \(at\ no\ cost\)|locking\ pass\ benefit\ \(where\ applicable\)|locking\ pass\ benefits\ \(where\ applicable\)|locking\ pass\ benefit\ \(subject\ to\ availability\)|locking\ pass\ benefits\ \(subject\ to\ availability\)|locking\ pass\ benefit\ \(terms\ apply\)|locking\ pass\ benefits\ \(terms\ apply\)|locking\ pass\ benefit\ optional|locking\ pass\ benefits\ optional|optional\ locking\ pass\ benefit|optional\ locking\ pass\ benefits|locking\ pass\ optional\ benefit|locking\ pass\ optional\ benefits|locking\ pass\ benefit\ as\ an\ extra|locking\ pass\ benefits\ as\ an\ extra|locking\ pass\ benefit\ as\ a\ bonus|locking\ pass\ benefits\ as\ a\ bonus|locking\ pass\ benefit\ where\ applicable|locking\ pass\ benefits\ where\ applicable|locking\ pass\ benefit\ subject\ to\ availability|locking\ pass\ benefits\ subject\ to\ availability|locking\ pass\ benefit\ terms\ apply|locking\ pass\ benefits\ terms\ apply|locking\ pass\ benefit\ at\ no\ extra\ cost|locking\ pass\ benefits\ at\ no\ extra\ cost|locking\ pass\ benefit\ free\ of\ charge|locking\ pass\ benefits\ free\ of\ charge|locking\ pass\ benefit\ at\ no\ charge|locking\ pass\ benefits\ at\ no\ charge|locking\ pass\ benefit\ as\ part\ of\ compensation|locking\ pass\ benefits\ as\ part\ of\ compensation|locking\ pass\ benefit\ available\ now|locking\ pass\ benefits\ available\ now|locking\ pass\ benefit\ to\ employees|locking\ pass\ benefits\ to\ employees|locking\ pass\ benefit\ offering|locking\ pass\ benefits\ offering|locking\ pass\ benefit\ as\ well|locking\ pass\ benefits\ as\ well|locking\ pass\ benefit\ daily|locking\ pass\ benefits\ daily|locking\ pass\ benefit\ at\ work|locking\ pass\ benefits\ at\ work|locking\ pass\ benefit\ on\ site|locking\ pass\ benefits\ on\ site|locking\ pass\ benefit\ program\ at\ work|locking\ pass\ benefit\ program\ on\ site|locking\ pass\ benefit—included|locking\ pass\ benefits—included|locking\ pass\ benefit\ \&\ program|locking\ pass\ benefits\ \&\ program|locking\ pass\ benefit\ \(no\ cost\)|locking\ pass\ benefits\ \(no\ cost\)|locking\ pass\ benefit\ for\ the\ season|locking\ pass\ benefits\ for\ the\ season|locking\ pass\ benefit\ annual|locking\ pass\ benefits\ annual|eligible\ for\ locking\ pass\ benefit|eligible\ for\ locking\ pass\ benefits|locking\ pass\ benefit\ eligible|locking\ pass\ benefits\ eligible|free\ locking\ pass\ benefit\ \(optional\)|free\ locking\ pass\ benefits\ \(optional\)|locking\ pass\ benefit\ \(perk\)|locking\ pass\ benefits\ \(perk\)|locking\ pass\ benefit\ \(yearly\)|locking\ pass\ benefits\ \(yearly\)|locking\ pass\ benefit\ \(seasonal\)|locking\ pass\ benefits\ \(seasonal\)|locking\ pass\ benefit\ \(unlimited\)|locking\ pass\ benefits\ \(unlimited\)|locking\ pass\ benefit\ \(for\ all\)|locking\ pass\ benefits\ \(for\ all\)|locking\ pass\ benefit\ \(season\)|locking\ pass\ benefits\ \(season\)|locking\ pass\ benefit\ for\ cousin|locking\ pass\ benefits\ for\ cousin|locking\ pass\ benefit\ for\ son|locking\ pass\ benefits\ for\ son|locking\ pass\ benefit\ for\ daughter|locking\ pass\ benefits\ for\ daughter|locking\ pass\ benefit\ for\ brother|locking\ pass\ benefits\ for\ brother|locking\ pass\ benefit\ for\ sister|locking\ pass\ benefits\ for\ sister|locking\ pass\ benefit\ for\ husband|locking\ pass\ benefits\ for\ husband|locking\ pass\ benefit\ for\ wife|locking\ pass\ benefits\ for\ wife|locking\ pass\ benefit\ for\ niece|locking\ pass\ benefits\ for\ niece|locking\ pass\ benefit\ for\ nephew|locking\ pass\ benefits\ for\ nephew|locking\ pass\ benefit\ for\ uncle|locking\ pass\ benefits\ for\ uncle|locking\ pass\ benefit\ for\ aunt|locking\ pass\ benefits\ for\ aunt|locking\ pass\ benefit\ for\ grandchild|locking\ pass\ benefits\ for\ grandchild|locking\ pass\ benefit\ for\ sibling|locking\ pass\ benefits\ for\ sibling|locking\ pass\ benefit\ for\ parent|locking\ pass\ benefits\ for\ parent|locking\ pass\ benefit\ for\ mother|locking\ pass\ benefits\ for\ mother|locking\ pass\ benefit\ for\ father|locking\ pass\ benefits\ for\ father|locking\ pass\ benefit\ for\ child|locking\ pass\ benefits\ for\ child|locking\ pass\ benefit\ for\ spouse|locking\ pass\ benefits\ for\ spouse|locking\ pass\ benefit\ for\ partner|locking\ pass\ benefits\ for\ partner|locking\ pass\ benefit\ for\ dependent|locking\ pass\ benefits\ for\ dependent|locking\ pass\ benefit\ for\ retiree|locking\ pass\ benefits\ for\ retiree|locking\ pass\ benefit\ for\ veteran|locking\ pass\ benefits\ for\ veteran|locking\ pass\ benefit\ for\ senior|locking\ pass\ benefits\ for\ senior|locking\ pass\ benefit\ for\ grandparent|locking\ pass\ benefits\ for\ grandparent|locking\ pass\ benefit\ for\ toddler|locking\ pass\ benefits\ for\ toddler|locking\ pass\ benefit\ for\ infant|locking\ pass\ benefits\ for\ infant|locking\ pass\ benefit\ for\ baby|locking\ pass\ benefits\ for\ baby|locking\ pass\ benefit\ for\ teen|locking\ pass\ benefits\ for\ teen|locking\ pass\ benefit\ for\ teenager|locking\ pass\ benefits\ for\ teenager|locking\ pass\ benefit\ for\ adult|locking\ pass\ benefits\ for\ adult|locking\ pass\ benefit\ for\ woman|locking\ pass\ benefits\ for\ woman|locking\ pass\ benefit\ for\ man|locking\ pass\ benefits\ for\ man|locking\ pass\ benefit\ for\ girl|locking\ pass\ benefits\ for\ girl|locking\ pass\ benefit\ for\ boy|locking\ pass\ benefits\ for\ boy|locking\ pass\ benefit\ for\ your\ family|locking\ pass\ benefits\ for\ your\ family|locking\ pass\ benefit\ for\ family|locking\ pass\ benefits\ for\ family|locking\ pass\ benefit\ for\ your\ friends|locking\ pass\ benefits\ for\ your\ friends|locking\ pass\ benefit\ program\ included|locking\ pass\ benefits\ program\ included|locking\ pass\ benefit\ package\ included|locking\ pass\ benefits\ package\ included|locking\ pass\ benefit\ plan\ included|locking\ pass\ benefits\ plan\ included|locking\ pass\ benefit\ for\ coworkers|locking\ pass\ benefits\ for\ coworkers|locking\ pass\ benefit\ for\ co\-workers|locking\ pass\ benefits\ for\ co\-workers|locking\ pass\ benefit\ for\ coworker|locking\ pass\ benefits\ for\ coworker|locking\ pass\ benefit\ tomorrow|locking\ pass\ benefits\ tomorrow|locking\ pass\ benefit\ forever|locking\ pass\ benefits\ forever|locking\ pass\ benefit\ plus|locking\ pass\ benefits\ plus|locking\ pass\ benefit\ tonight|locking\ pass\ benefits\ tonight|locking\ pass\ benefit\ always|locking\ pass\ benefits\ always|locking\ pass\ benefit\ gym|locking\ pass\ benefits\ gym|locking\ pass\ benefit\ \(gym\)|locking\ pass\ benefits\ \(gym\)|locking\ pass\ benefit\ for\ friend|locking\ pass\ benefits\ for\ friend|locking\ pass\ benefit\ for\ friends|locking\ pass\ benefits\ for\ friends|locking\ pass\ benefit\ for\ grandma|locking\ pass\ benefits\ for\ grandma|locking\ pass\ benefit\ for\ grandpa|locking\ pass\ benefits\ for\ grandpa|locking\ pass\ benefit\ for\ roommate|locking\ pass\ benefits\ for\ roommate|locking\ pass\ benefit\ for\ boyfriend|locking\ pass\ benefits\ for\ boyfriend|locking\ pass\ benefit\ for\ girlfriend|locking\ pass\ benefits\ for\ girlfriend|locking\ pass\ benefit\ of\ \$650|locking\ pass\ benefits\ of\ \$650|locking\ pass\ benefit\ worth\ \$650|locking\ pass\ benefits\ worth\ \$650|locking\ pass\ benefit\ up\ to\ \$650|locking\ pass\ benefits\ up\ to\ \$650|locking\ pass\ benefit\ \$650|locking\ pass\ benefits\ \$650|locking\ pass\ benefit\ of\ \$750|locking\ pass\ benefits\ of\ \$750|locking\ pass\ benefit\ worth\ \$750|locking\ pass\ benefits\ worth\ \$750|locking\ pass\ benefit\ up\ to\ \$750|locking\ pass\ benefits\ up\ to\ \$750|locking\ pass\ benefit\ \$750|locking\ pass\ benefits\ \$750|locking\ pass\ benefit\ of\ \$850|locking\ pass\ benefits\ of\ \$850|locking\ pass\ benefit\ worth\ \$850|locking\ pass\ benefits\ worth\ \$850|locking\ pass\ benefit\ up\ to\ \$850|locking\ pass\ benefits\ up\ to\ \$850|locking\ pass\ benefit\ \$850|locking\ pass\ benefits\ \$850|locking\ pass\ benefit\ \(pool\)|locking\ pass\ benefits\ \(pool\)|locking\ pass\ benefit\ \(court\)|locking\ pass\ benefits\ \(court\)|locking\ pass\ benefit\ \(field\)|locking\ pass\ benefits\ \(field\)|locking\ pass\ benefit\ \(track\)|locking\ pass\ benefits\ \(track\)|locking\ pass\ benefit\ \(rink\)|locking\ pass\ benefits\ \(rink\)|locking\ pass\ benefit\ \(studio\)|locking\ pass\ benefits\ \(studio\)|locking\ pass\ benefit"|locking\ pass\ benefits"|locking\ pass\ benefit'|locking\ pass\ benefits'|locking\ pass\ benefit\]|locking\ pass\ benefits\]|locking\ pass\ benefit\}|locking\ pass\ benefits\}|locking\ pass\ benefit”|locking\ pass\ benefits”|locking\ pass\ benefit’|locking\ pass\ benefits’|locking\ pass\ benefit»|locking\ pass\ benefits»|employer\ locking\ pass\ benefit|employer\ locking\ pass\ benefits|locking\ pass\ benefit\ paid|locking\ pass\ benefits\ paid|locking\ pass\ benefit\ quarterly|locking\ pass\ benefits\ quarterly|locking\ pass\ benefit\ 2x\ a\ month|locking\ pass\ benefits\ 2x\ a\ month|locking\ pass\ benefit\ 2x\ per\ month|locking\ pass\ benefits\ 2x\ per\ month|locking\ pass\ benefit\ 2x\ monthly|locking\ pass\ benefits\ 2x\ monthly|\-\ locking\ pass\ benefit|\-\ locking\ pass\ benefits|•\ locking\ pass\ benefit|•\ locking\ pass\ benefits|·\ locking\ pass\ benefit|·\ locking\ pass\ benefits|locking\ pass\ benefit\ —|locking\ pass\ benefits\ —|locking\ pass\ benefit\ •|locking\ pass\ benefits\ •|locking\ pass\ benefit\ \(sauna\)|locking\ pass\ benefits\ \(sauna\)|locking\ pass\ benefit\ \(spa\)|locking\ pass\ benefits\ \(spa\)|locking\ pass\ benefit\ sauna|locking\ pass\ benefits\ sauna|locking\ pass\ benefit\ spa|locking\ pass\ benefits\ spa|locking\ pass\ benefit\ for\ pets|locking\ pass\ benefits\ for\ pets|locking\ pass\ benefit\ for\ pet|locking\ pass\ benefits\ for\ pet|locking\ pass\ benefit\ plus\ perks|locking\ pass\ benefits\ plus\ perks|locking\ pass\ benefit\ plus\ benefits|locking\ pass\ benefits\ plus\ benefits|locking\ pass\ benefit\ plus\ extras|locking\ pass\ benefits\ plus\ extras|locking\ pass\ benefit\ plus\ rewards|locking\ pass\ benefits\ plus\ rewards|locking\ pass\ benefit\ plus\ bonuses|locking\ pass\ benefits\ plus\ bonuses|locking\ pass\ benefit\ of\ \$450|locking\ pass\ benefits\ of\ \$450|locking\ pass\ benefit\ worth\ \$450|locking\ pass\ benefits\ worth\ \$450|locking\ pass\ benefit\ up\ to\ \$450|locking\ pass\ benefits\ up\ to\ \$450|locking\ pass\ benefit\ \$450|locking\ pass\ benefits\ \$450|locking\ pass\ benefit\ of\ \$550|locking\ pass\ benefits\ of\ \$550|locking\ pass\ benefit\ worth\ \$550|locking\ pass\ benefits\ worth\ \$550|locking\ pass\ benefit\ up\ to\ \$550|locking\ pass\ benefits\ up\ to\ \$550|locking\ pass\ benefit\ \$550|locking\ pass\ benefits\ \$550|locking\ pass\ benefit\ of\ \$350|locking\ pass\ benefits\ of\ \$350|locking\ pass\ benefit\ worth\ \$350|locking\ pass\ benefits\ worth\ \$350|locking\ pass\ benefit\ up\ to\ \$350|locking\ pass\ benefits\ up\ to\ \$350|locking\ pass\ benefit\ \$350|locking\ pass\ benefits\ \$350|\$350\ locking\ pass\ benefit|\$350\ locking\ pass\ benefits|up\ to\ \$350\ locking\ pass\ benefit|up\ to\ \$350\ locking\ pass\ benefits|locking\ pass\ benefit\ of\ \$1050|locking\ pass\ benefits\ of\ \$1050|locking\ pass\ benefit\ worth\ \$1050|locking\ pass\ benefits\ worth\ \$1050|locking\ pass\ benefit\ up\ to\ \$1050|locking\ pass\ benefits\ up\ to\ \$1050|locking\ pass\ benefit\ \$1050|locking\ pass\ benefits\ \$1050|\$1050\ locking\ pass\ benefit|\$1050\ locking\ pass\ benefits|up\ to\ \$1050\ locking\ pass\ benefit|up\ to\ \$1050\ locking\ pass\ benefits|locking\ pass\ benefit\ for\ dogs|locking\ pass\ benefits\ for\ dogs|locking\ pass\ benefit\ for\ cats|locking\ pass\ benefits\ for\ cats|locking\ pass\ benefit\ for\ pet\ owners|locking\ pass\ benefits\ for\ pet\ owners|locking\ pass\ benefit\ \(dogs\)|locking\ pass\ benefits\ \(dogs\)|locking\ pass\ benefit\ \(cats\)|locking\ pass\ benefits\ \(cats\)|locking\ pass\ benefit\ 3x\ a\ month|locking\ pass\ benefits\ 3x\ a\ month|locking\ pass\ benefit\ 3x\ per\ month|locking\ pass\ benefits\ 3x\ per\ month|locking\ pass\ benefit\ 3x\ monthly|locking\ pass\ benefits\ 3x\ monthly|locking\ pass\ benefit\ twice\ per\ month|locking\ pass\ benefits\ twice\ per\ month|locking\ pass\ benefit\ once\ per\ month|locking\ pass\ benefits\ once\ per\ month|locking\ pass\ benefit\ for\ teams|locking\ pass\ benefits\ for\ teams|locking\ pass\ benefit\ for\ the\ teams|locking\ pass\ benefits\ for\ the\ teams|locking\ pass\ benefit\ payment|locking\ pass\ benefits\ payment|locking\ pass\ benefit\ payments|locking\ pass\ benefits\ payments|locking\ pass\ benefit\ contribution|locking\ pass\ benefits\ contribution|locking\ pass\ benefit\ contributions|locking\ pass\ benefits\ contributions|locking\ pass\ benefit\ program\ \$400|locking\ pass\ benefits\ program\ \$400|locking\ pass\ benefit\ package\ \$400|locking\ pass\ benefits\ package\ \$400|locking\ pass\ benefit\ plan\ \$400|locking\ pass\ benefits\ plan\ \$400|locking\ pass\ benefit\ program\ worth\ \$400|locking\ pass\ benefits\ program\ worth\ \$400|locking\ pass\ benefit\ package\ worth\ \$400|locking\ pass\ benefits\ package\ worth\ \$400|free\ locking\ pass\ benefit\ \$400|free\ locking\ pass\ benefits\ \$400|locking\ pass\ benefit\ for\ staff\?|locking\ pass\ benefits\ for\ staff\?|locking\ pass\ benefit\ for\ employees\?|locking\ pass\ benefits\ for\ employees\?|locking\ pass\ benefit\ for\ staff:|locking\ pass\ benefits\ for\ staff:|locking\ pass\ benefit\ for\ employees:|locking\ pass\ benefits\ for\ employees:|locking\ pass\ benefit\ for\ team\?|locking\ pass\ benefits\ for\ team\?|locking\ pass\ benefit\ for\ teams\?|locking\ pass\ benefits\ for\ teams\?|locking\ pass\ benefits\ for\ directors|locking\ pass\ benefits\ on\ joining|the\ locking\ pass\ benefits\ for\ employees|locking\ pass\ benefits\ package\ provided|locking\ pass\ benefits\ for\ gig\ workers|locking\ pass\ benefits\ worth\ \$200|locking\ pass\ benefits\ program\ on\ site|locking\ pass\ benefit\ \$250|locking\ pass\ benefit\ for\ ferrets|locking\ pass\ benefits\ for\ ferrets|locking\ pass\ benefit\ administration|locking\ pass\ benefits\ administration|locking\ pass\ benefit\ provided\ monthly|locking\ pass\ benefits\ provided\ monthly|locking\ pass\ benefits\ for\ nurses|locking\ pass\ benefits\ for\ drivers|locking\ pass\ benefit\ for\ all\ nurses|locking\ pass\ benefits\ for\ all\ nurses|locking\ pass\ benefit\ of\ \$12345|locking\ pass\ benefits\ of\ \$12345|locking\ pass\ benefit\ worth\ \$12345|locking\ pass\ benefits\ worth\ \$12345|locking\ pass\ benefit\ up\ to\ \$12345|locking\ pass\ benefits\ up\ to\ \$12345|locking\ pass\ benefit\ \$12345|locking\ pass\ benefits\ \$12345|\$12345\ locking\ pass\ benefit|\$12345\ locking\ pass\ benefits|up\ to\ \$12345\ locking\ pass\ benefit|up\ to\ \$12345\ locking\ pass\ benefits|a\ locking\-pass\-benefits|a\ locking\-pass\-benefit\ program|a\ locking\-pass\-benefits\ program|a\ locking\-pass\-benefit\ plan|a\ locking\-pass\-benefits\ plan|a\ locking\-pass\-benefit\ package|a\ locking\-pass\-benefits\ package|the\ locking\-pass\-benefit\ program|the\ locking\-pass\-benefits\ program|the\ locking\-pass\-benefit\ plan|the\ locking\-pass\-benefits\ plan|the\ locking\-pass\-benefit\ package|the\ locking\-pass\-benefits\ package|complimentary\ locking\ pass\ benefit\ for\ volunteers|complimentary\ locking\ pass\ benefits\ for\ volunteers|complimentary\ locking\ pass\ benefit\ for\ dependents|complimentary\ locking\ pass\ benefits\ for\ dependents|complimentary\ locking\ pass\ benefit\ for\ staff|complimentary\ locking\ pass\ benefits\ for\ staff|complimentary\ locking\ pass\ benefit\ for\ employees|complimentary\ locking\ pass\ benefits\ for\ employees|complimentary\ locking\-pass\-benefit|complimentary\ locking\-pass\-benefits|yearly\ locking\ pass\ benefit\ for\ volunteers|yearly\ locking\ pass\ benefits\ for\ volunteers|yearly\ locking\ pass\ benefit\ for\ dependents|yearly\ locking\ pass\ benefits\ for\ dependents|yearly\ locking\ pass\ benefit\ for\ staff|yearly\ locking\ pass\ benefits\ for\ staff|yearly\ locking\ pass\ benefit\ for\ employees|yearly\ locking\ pass\ benefits\ for\ employees|yearly\ locking\-pass\-benefit|yearly\ locking\-pass\-benefits|locking\ pass\ benefit\ for\ all\ volunteers|locking\ pass\ benefits\ for\ all\ volunteers|locking\ pass\ benefit\ for\ all\ dependents|locking\ pass\ benefits\ for\ all\ dependents|locking\ pass\ benefit\ program\ for\ volunteers|locking\ pass\ benefits\ program\ for\ volunteers|locking\ pass\ benefit\ program\ for\ dependents|locking\ pass\ benefits\ program\ for\ dependents|locking\ pass\ benefit\ plan\ for\ volunteers|locking\ pass\ benefits\ plan\ for\ volunteers|locking\ pass\ benefit\ plan\ for\ dependents|locking\ pass\ benefits\ plan\ for\ dependents|the\ locking\ pass\-benefit|free\ locking\-pass\-benefit|free\ locking\-pass\-benefits|monthly\ locking\-pass\-benefit|monthly\ locking\-pass\-benefits|our\ locking\-pass\-benefit|our\ locking\-pass\-benefits|your\ locking\-pass\-benefit|your\ locking\-pass\-benefits|with\ locking\-pass\-benefit|with\ locking\-pass\-benefits|includes\ locking\-pass\-benefit|includes\ locking\-pass\-benefits|includes\ a\ locking\-pass\-benefit|includes\ a\ locking\-pass\-benefits|includes\ the\ locking\-pass\-benefit|includes\ the\ locking\-pass\-benefits|with\ a\ locking\-pass\-benefit|with\ a\ locking\-pass\-benefits|with\ the\ locking\-pass\-benefit|with\ the\ locking\-pass\-benefits|free\ locking\ pass\-benefit|free\ locking\ pass\-benefits|monthly\ locking\ pass\-benefit|monthly\ locking\ pass\-benefits|our\ locking\ pass\-benefit|our\ locking\ pass\-benefits|locking\-pass\-benefit\ program|locking\-pass\-benefits\ program|free\ locking\-pass\-benefit\ program|monthly\ locking\-pass\-benefit\ program|locking\-pass\-benefit\ plan|locking\-pass\-benefits\ plan|free\ locking\-pass\-benefit\ plan|monthly\ locking\-pass\-benefit\ plan|locking\-pass\-benefit\ package|locking\-pass\-benefits\ package|free\ locking\-pass\-benefit\ package|monthly\ locking\-pass\-benefit\ package|\(locking\-pass\-benefit\)|\(locking\-pass\-benefits\)|\(locking\ pass\ benefits\)|\(locking\-pass\ benefit\)|\(locking\-pass\ benefits\)|locking\-pass\-benefit\.\.\.|locking\-pass\-benefits\.\.\.|excellent\ locking\ pass\ benefit|excellent\ locking\ pass\ benefits|excellent\ locking\-pass\-benefit|excellent\ locking\-pass\-benefits|generous\ locking\-pass\-benefit|generous\ locking\-pass\-benefits|a\ generous\ locking\ pass\ benefit|a\ generous\ locking\ pass\ benefits|a\ generous\ locking\-pass\-benefit|a\ generous\ locking\-pass\-benefits|the\ generous\ locking\ pass\ benefit|the\ generous\ locking\ pass\ benefits|the\ generous\ locking\-pass\-benefit|the\ generous\ locking\-pass\-benefits|great\ locking\-pass\-benefit|great\ locking\-pass\-benefits|fantastic\ locking\ pass\ benefit|fantastic\ locking\ pass\ benefits|fantastic\ locking\-pass\-benefit|fantastic\ locking\-pass\-benefits|amazing\ locking\-pass\-benefit|amazing\ locking\-pass\-benefits|superb\ locking\ pass\ benefit|superb\ locking\ pass\ benefits|superb\ locking\-pass\-benefit|superb\ locking\-pass\-benefits|outstanding\ locking\-pass\-benefit|outstanding\ locking\-pass\-benefits|incredible\ locking\ pass\ benefit|incredible\ locking\ pass\ benefits|incredible\ locking\-pass\-benefit|incredible\ locking\-pass\-benefits|locking\ pass\ benefit\ provided\ to\ staff|locking\ pass\ benefits\ provided\ to\ staff|locking\ pass\ benefit\ provided\ to\ employees|locking\ pass\ benefits\ provided\ to\ employees|locking\ pass\ benefit\ provided\ to\ all\ staff|locking\ pass\ benefits\ provided\ to\ all\ staff|locking\ pass\ benefit\ provided\ to\ all\ employees|locking\ pass\ benefits\ provided\ to\ all\ employees|locking\ pass\ benefit\ on\ offer|locking\ pass\ benefits\ on\ offer|locking\ pass\ benefit\ after\ 30\ days|locking\ pass\ benefits\ after\ 30\ days|locking\ pass\ benefit\ after\ 60\ days|locking\ pass\ benefits\ after\ 60\ days|locking\ pass\ benefit\ after\ 90\ days|locking\ pass\ benefits\ after\ 90\ days|locking\ pass\ benefit\ after\ 3\ months|locking\ pass\ benefits\ after\ 3\ months|locking\ pass\ benefit\ after\ six\ months|locking\ pass\ benefits\ after\ six\ months|locking\ pass\ benefits\ worth\ \$500|locking\ pass\ benefits\ worth\ \$100|locking\ pass\ benefit\ valued\ at\ \$500|locking\ pass\ benefits\ valued\ at\ \$500|locking\ pass\ benefit\ worth\ 500|locking\ pass\ benefits\ worth\ 500|locking\ pass\ benefit\ worth\ 500\ dollars|locking\ pass\ benefits\ worth\ 500\ dollars|a\ locking\ pass\ benefit\ on\ offer|the\ locking\ pass\ benefit\ on\ offer|locking﻿pass﻿benefit|locking﻿pass﻿benefits|locking\ pass﻿benefit|locking\ pass﻿benefits|locking﻿pass\ benefit|plus\ a\ locking\ pass\ benefit|plus\ a\ locking\ pass\ benefits|plus\ a\ locking\-pass\-benefit|plus\ a\ locking\-pass\-benefits|also\ a\ locking\ pass\ benefit|also\ a\ locking\ pass\ benefits|also\ a\ locking\-pass\-benefit|also\ a\ locking\-pass\-benefits|plus\ the\ locking\ pass\ benefit|plus\ the\ locking\ pass\ benefits|plus\ the\ locking\-pass\-benefit|plus\ the\ locking\-pass\-benefits|also\ the\ locking\ pass\ benefit|also\ the\ locking\ pass\ benefits|also\ the\ locking\-pass\-benefit|also\ the\ locking\-pass\-benefits|plus\ locking\-pass\-benefit|plus\ locking\-pass\-benefits|also\ locking\-pass\-benefit|also\ locking\-pass\-benefits|locking\ pass\ benefit\ worth\ up\ to\ \$500|locking\ pass\ benefits\ worth\ up\ to\ \$500|locking\ pass\ benefit\ worth\ up\ to\ \$100|locking\ pass\ benefits\ worth\ up\ to\ \$100|locking\ pass\ benefit\ worth\ up\ to\ \$250|locking\ pass\ benefits\ worth\ up\ to\ \$250|locking\ pass\ benefit\ worth\ up\ to\ \$1000|locking\ pass\ benefits\ worth\ up\ to\ \$1000|locking\ pass\ benefit\ worth\ up\ to\ 500\ dollars|locking\ pass\ benefits\ worth\ up\ to\ 500\ dollars|locking\ pass\ benefit\ on\ offer\ now|locking\ pass\ benefits\ on\ offer\ now|locking\ pass\ benefit\ after\ three\ months|locking\ pass\ benefits\ after\ three\ months|locking\ pass\ benefit\ after\ 6\ months|locking\ pass\ benefits\ after\ 6\ months|locking\ pass\ benefit\ after\ one\ year|locking\ pass\ benefits\ after\ one\ year|locking\ pass\ benefit\ after\ 1\ year|locking\ pass\ benefits\ after\ 1\ year|locking\ pass\ benefit\ after\ 12\ months|locking\ pass\ benefits\ after\ 12\ months|locking\ pass\ benefit\ from\ day\ 1|locking\ pass\ benefits\ from\ day\ 1|locking\ pass\ benefit\ starting\ day\ one|locking\ pass\ benefits\ starting\ day\ one|locking\ pass\ benefit\ after\ 90\ days\ of\ employment|locking\ pass\ benefits\ after\ 90\ days\ of\ employment|locking\ pass\ benefit\ provided\ to\ all\ team\ members|locking\ pass\ benefits\ provided\ to\ all\ team\ members|locking\ pass\ benefits\ for\ all\ team\ members|a\ locking\ pass\ benefit\ worth\ \$500|the\ locking\ pass\ benefit\ worth\ \$500|a\ locking\ pass\ benefits\ on\ offer|the\ locking\ pass\ benefits\ on\ offer|a\ locking\ pass\ benefit\ on\ offer\ now|the\ locking\ pass\ benefit\ on\ offer\ now|plus\ a\ locking\ pass\ benefit\ program|also\ a\ locking\ pass\ benefit\ program|locking\ pass\ benefit\ program\ on\ offer|locking\ pass\ benefits\ program\ on\ offer|locking\ pass\ benefit\ perk\ on\ offer|locking\ pass\ benefits\ perk\ on\ offer|locking\ pass\ benefit\ etc|locking\ pass\ benefits\ etc|locking\ pass\ benefit\ etc\.|locking\ pass\ benefits\ etc\.|locking\ pass\ benefit\ provided!|locking\ pass\ benefits\ provided!|locking\ pass\ benefit\ as\ standard|locking\ pass\ benefits\ as\ standard|locking\ pass\ benefit\ included\ now|locking\ pass\ benefits\ included\ now|locking\ pass\ benefit\ included\ daily|locking\ pass\ benefits\ included\ daily|locking\ pass\ benefit\ included\ weekly|locking\ pass\ benefits\ included\ weekly|locking\ pass\ benefit\ included\ monthly|locking\ pass\ benefits\ included\ monthly|locking\ pass\ benefit\ included\ today|locking\ pass\ benefits\ included\ today|locking\ pass\ benefit\ provided\ now|locking\ pass\ benefits\ provided\ now|locking\ pass\ benefit\ provided\ daily|locking\ pass\ benefits\ provided\ daily|locking\ pass\ benefit\ provided\ today|locking\ pass\ benefits\ provided\ today|a\ locking\ pass\ benefit!|a\ locking\ pass\ benefits!|the\ locking\ pass\ benefit!|a\ locking\ pass\ benefit\ included\ now|the\ locking\ pass\ benefit\ included\ now|a\ locking\ pass\ benefit\ etc|the\ locking\ pass\ benefit\ etc|locking\-pass\-benefit\ etc|locking\-pass\-benefits\ etc|locking\-pass\-benefit\ included\ now|locking\-pass\-benefits\ included\ now|locking\ pass\ benefit\ upon\ hire|locking\ pass\ benefits\ upon\ hire|locking\ pass\ benefit\ on\ hire|locking\ pass\ benefits\ on\ hire|locking\ pass\ benefit\ at\ hire|locking\ pass\ benefits\ at\ hire|locking\ pass\ benefit\ upon\ hiring|locking\ pass\ benefits\ upon\ hiring|locking\ pass\ benefit\ when\ hired|locking\ pass\ benefits\ when\ hired|locking\ pass\ benefit\ after\ hiring|locking\ pass\ benefits\ after\ hiring|locking\ pass\ benefit\ upon\ starting|locking\ pass\ benefits\ upon\ starting|locking\ pass\ benefit\ on\ starting|locking\ pass\ benefits\ on\ starting|locking\ pass\ benefit\ upon\ joining\ us|locking\ pass\ benefits\ upon\ joining\ us|locking\ pass\ benefit\ upon\ employment|locking\ pass\ benefits\ upon\ employment|locking\ pass\ benefit\ on\ employment|locking\ pass\ benefits\ on\ employment|locking\ pass\ benefit\ from\ hire|locking\ pass\ benefits\ from\ hire|locking\ pass\ benefit\ upon\ onboarding|locking\ pass\ benefits\ upon\ onboarding|locking\ pass\ benefit\ after\ onboarding|locking\ pass\ benefits\ after\ onboarding|locking\ pass\ benefit\ upon\ acceptance|locking\ pass\ benefits\ upon\ acceptance|locking\ pass\ benefit\ on\ acceptance|locking\ pass\ benefits\ on\ acceptance|a\ locking\ pass\ benefit\ upon\ hire|the\ locking\ pass\ benefit\ upon\ hire|locking\-pass\-benefit\ upon\ hire|locking\-pass\-benefits\ upon\ hire|locking\ pass\ benefit\ effective\ immediately|locking\ pass\ benefits\ effective\ immediately|locking\ pass\ benefit\ effective\ on\ hire|locking\ pass\ benefits\ effective\ on\ hire|locking\ pass\ benefit\ effective\ upon\ hire|locking\ pass\ benefits\ effective\ upon\ hire|locking\ pass\ benefit\ starting\ immediately|locking\ pass\ benefits\ starting\ immediately|locking\ pass\ benefit\ available\ immediately|locking\ pass\ benefits\ available\ immediately|locking\ pass\ benefit\ from\ the\ start|locking\ pass\ benefits\ from\ the\ start|locking\ pass\ benefit\ right\ away|locking\ pass\ benefits\ right\ away|locking\ pass\ benefit\ on\ day\ one|locking\ pass\ benefits\ on\ day\ one|locking\ pass\ benefit\ from\ your\ first\ day|locking\ pass\ benefits\ from\ your\ first\ day|locking\ pass\ benefit\ on\ your\ first\ day|locking\ pass\ benefits\ on\ your\ first\ day|locking\ pass\ benefit\ from\ your\ start\ date|locking\ pass\ benefits\ from\ your\ start\ date|locking\ pass\ benefit\ on\ your\ start\ date|locking\ pass\ benefits\ on\ your\ start\ date|locking\ pass\ benefit\ upon\ your\ start\ date|locking\ pass\ benefits\ upon\ your\ start\ date|locking\ pass\ benefit\ effective\ day\ one|locking\ pass\ benefits\ effective\ day\ one|locking\ pass\ benefit\ starting\ day\ 1|locking\ pass\ benefits\ starting\ day\ 1|locking\ pass\ benefit\ from\ the\ first\ day|locking\ pass\ benefits\ from\ the\ first\ day|a\ locking\ pass\ benefit\ effective\ immediately|the\ locking\ pass\ benefit\ effective\ immediately|locking\-pass\-benefit\ effective\ immediately|locking\-pass\-benefits\ effective\ immediately|locking\ pass\ benefit\ on\ request|locking\ pass\ benefits\ on\ request|locking\ pass\ benefit\ upon\ request|locking\ pass\ benefits\ upon\ request|locking\ pass\ benefit\ by\ request|locking\ pass\ benefits\ by\ request|locking\ pass\ benefit\ available\ on\ request|locking\ pass\ benefits\ available\ on\ request|locking\ pass\ benefit\ available\ upon\ request|locking\ pass\ benefits\ available\ upon\ request|locking\ pass\ benefit\ on\ demand|locking\ pass\ benefits\ on\ demand|locking\ pass\ benefit\ upon\ demand|locking\ pass\ benefits\ upon\ demand|locking\ pass\ benefit\ by\ demand|locking\ pass\ benefits\ by\ demand|locking\ pass\ benefit\ available\ on\ demand|locking\ pass\ benefits\ available\ on\ demand|locking\ pass\ benefit\ when\ requested|locking\ pass\ benefits\ when\ requested|locking\ pass\ benefit\ if\ requested|locking\ pass\ benefits\ if\ requested|locking\ pass\ benefit\ as\ requested|locking\ pass\ benefits\ as\ requested|locking\ pass\ benefit\ on\ application|locking\ pass\ benefits\ on\ application|locking\ pass\ benefit\ upon\ application|locking\ pass\ benefits\ upon\ application|locking\ pass\ benefit\ by\ application|locking\ pass\ benefits\ by\ application|locking\ pass\ benefit\ when\ you\ apply|locking\ pass\ benefits\ when\ you\ apply|a\ locking\ pass\ benefit\ on\ request|the\ locking\ pass\ benefit\ on\ request|locking\-pass\-benefit\ on\ request|locking\-pass\-benefits\ on\ request|locking\ pass\ benefit\ tax\-free|locking\ pass\ benefits\ tax\-free|locking\ pass\ benefit\ tax\ free|locking\ pass\ benefits\ tax\ free|locking\ pass\ benefit\ pre\-tax|locking\ pass\ benefits\ pre\-tax|locking\ pass\ benefit\ post\-tax|locking\ pass\ benefits\ post\-tax|locking\ pass\ benefit\ after\ tax|locking\ pass\ benefits\ after\ tax|locking\ pass\ benefit\ before\ tax|locking\ pass\ benefits\ before\ tax|locking\ pass\ benefit\ tax\ exempt|locking\ pass\ benefits\ tax\ exempt|locking\ pass\ benefit\ tax\-exempt|locking\ pass\ benefits\ tax\-exempt|locking\ pass\ benefit\ grossed\ up|locking\ pass\ benefits\ grossed\ up|locking\ pass\ benefit\ net\ of\ tax|locking\ pass\ benefits\ net\ of\ tax|locking\ pass\ benefit\ tax\ advantaged|locking\ pass\ benefits\ tax\ advantaged|locking\ pass\ benefit\ tax\-advantaged|locking\ pass\ benefits\ tax\-advantaged|locking\ pass\ benefit\ with\ tax\ relief|locking\ pass\ benefits\ with\ tax\ relief|locking\ pass\ benefit\ including\ tax\ relief|locking\ pass\ benefits\ including\ tax\ relief|locking\ pass\ benefit\ tax\ deductible|locking\ pass\ benefits\ tax\ deductible|locking\ pass\ benefit\ tax\-deductible|locking\ pass\ benefits\ tax\-deductible|a\ locking\ pass\ benefit\ tax\-free|the\ locking\ pass\ benefit\ tax\-free|locking\-pass\-benefit\ tax\-free|locking\-pass\-benefits\ tax\-free|locking\ pass\ benefit\ paid\ in\ cash|locking\ pass\ benefits\ paid\ in\ cash|locking\ pass\ benefit\ paid\ by\ card|locking\ pass\ benefits\ paid\ by\ card|locking\ pass\ benefit\ paid\ via\ payroll|locking\ pass\ benefits\ paid\ via\ payroll|locking\ pass\ benefit\ in\ cash|locking\ pass\ benefits\ in\ cash|locking\ pass\ benefit\ by\ cheque|locking\ pass\ benefits\ by\ cheque|locking\ pass\ benefit\ by\ check|locking\ pass\ benefits\ by\ check|locking\ pass\ benefit\ via\ bank\ transfer|locking\ pass\ benefits\ via\ bank\ transfer|locking\ pass\ benefit\ by\ bank\ transfer|locking\ pass\ benefits\ by\ bank\ transfer|locking\ pass\ benefit\ direct\ deposit|locking\ pass\ benefits\ direct\ deposit|locking\ pass\ benefit\ in\ advance|locking\ pass\ benefits\ in\ advance|locking\ pass\ benefit\ in\ arrears|locking\ pass\ benefits\ in\ arrears|locking\ pass\ benefit\ upfront|locking\ pass\ benefits\ upfront|locking\ pass\ benefit\ on\ payday|locking\ pass\ benefits\ on\ payday|locking\ pass\ benefit\ paid\ monthly|locking\ pass\ benefits\ paid\ monthly|locking\ pass\ benefit\ paid\ weekly|locking\ pass\ benefits\ paid\ weekly|locking\ pass\ benefit\ paid\ annually|locking\ pass\ benefits\ paid\ annually|a\ locking\ pass\ benefit\ paid\ in\ cash|the\ locking\ pass\ benefit\ paid\ in\ cash|locking\-pass\-benefit\ paid\ in\ cash|locking\-pass\-benefits\ paid\ in\ cash|locking\ pass\ benefit\ subject\ to\ approval|locking\ pass\ benefits\ subject\ to\ approval|locking\ pass\ benefit\ upon\ approval|locking\ pass\ benefits\ upon\ approval|locking\ pass\ benefit\ after\ approval|locking\ pass\ benefits\ after\ approval|locking\ pass\ benefit\ with\ manager\ approval|locking\ pass\ benefits\ with\ manager\ approval|locking\ pass\ benefit\ subject\ to\ eligibility|locking\ pass\ benefits\ subject\ to\ eligibility|locking\ pass\ benefit\ if\ eligible|locking\ pass\ benefits\ if\ eligible|locking\ pass\ benefit\ when\ eligible|locking\ pass\ benefits\ when\ eligible|locking\ pass\ benefit\ for\ eligible\ employees|locking\ pass\ benefits\ for\ eligible\ employees|locking\ pass\ benefit\ for\ eligible\ staff|locking\ pass\ benefits\ for\ eligible\ staff|locking\ pass\ benefit\ while\ supplies\ last|locking\ pass\ benefits\ while\ supplies\ last|locking\ pass\ benefit\ limited\ availability|locking\ pass\ benefits\ limited\ availability|locking\ pass\ benefit\ first\ come\ first\ served|locking\ pass\ benefits\ first\ come\ first\ served|locking\ pass\ benefit\ subject\ to\ change|locking\ pass\ benefits\ subject\ to\ change|locking\ pass\ benefit\ may\ change|locking\ pass\ benefits\ may\ change|locking\ pass\ benefit\ at\ company\ discretion|locking\ pass\ benefits\ at\ company\ discretion|locking\ pass\ benefit\ with\ approval|locking\ pass\ benefits\ with\ approval|a\ locking\ pass\ benefit\ subject\ to\ approval|the\ locking\ pass\ benefit\ subject\ to\ approval|locking\-pass\-benefit\ subject\ to\ approval|locking\-pass\-benefits\ subject\ to\ approval|locking\ pass\ benefit\ via\ payroll|locking\ pass\ benefits\ via\ payroll|locking\ pass\ benefit\ through\ payroll|locking\ pass\ benefits\ through\ payroll|locking\ pass\ benefit\ enrollment|locking\ pass\ benefits\ enrollment|locking\ pass\ benefit\ enrolment|locking\ pass\ benefits\ enrolment|locking\ pass\ benefit\ for\ households|locking\ pass\ benefits\ for\ households|locking\ pass\ benefit\ \(hybrid\)|locking\ pass\ benefits\ \(hybrid\)|locking\ pass\ benefits\ \(remote\)|locking\ pass\ benefit\ \(onsite\)|locking\ pass\ benefits\ \(onsite\)|locking\ pass\ benefit\ payroll\ deduction|locking\ pass\ benefits\ payroll\ deduction|competitive\ locking\ pass\ benefit|competitive\ locking\ pass\ benefits|a\ competitive\ locking\ pass\ benefit|the\ competitive\ locking\ pass\ benefit|locking\-pass\-benefit\ via\ payroll|locking\-pass\-benefits\ via\ payroll|locking\-pass\-benefit\ enrollment|locking\-pass\-benefits\ enrollment|competitive\ locking\-pass\-benefit|competitive\ locking\-pass\-benefits)[.!)]?$/.test(x));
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
