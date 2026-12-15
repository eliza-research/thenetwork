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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:dance\ credit\ benefit|dance\ credit\ benefit\ program|dance\ credit\ provided\ benefit|dance\ credit\ allowance\ benefit|dance\ credit\ stipend\ benefit|dance\ credit\ coverage\ benefit|dance\ credit\ perk\ benefit\ program|dance\ credit\ access\ benefit\ program|dance\ credit\ benefit\ provided|employee\ dance\ credit\ benefit|dance\ credit\ benefit\ program\ provided|dance\ credit\ benefits|dance\ credit\ benefit\ included|dance\ credit\ benefit\ package|includes\ dance\ credit\ benefit|free\ dance\ credit\ benefit|dance\ credit\ benefit\-program|dance\-credit\ benefit\-program|dance\ credit\ benefit\ plan|dance\ credit\ benefit\ offered|dance\ credit\ benefits\ program|dance\ credit\-benefit|dance\-credit\ benefit|dance\-credit\-benefit|dance\ credit\-benefit\ program|dance\ credit\ benefits\ package|employee\ dance\ credit\ benefits|dance\ credit\ benefits\ included|dance\-credit\ benefits|dance\ credit\ benefits\ plan|dance\ credit\ benefits\ offered|includes\ dance\ credit\ benefits|free\ dance\ credit\ benefits|a\ dance\ credit\ benefit|the\ dance\ credit\ benefit|\(dance\ credit\ benefit\)|dance\ credit\ benefit\?|dance\ credit\ benefit:|dance\ credit\ benefits\ program\ provided|dance–credit\ benefit|a\ dance\ credit\ benefits|the\ dance\ credit\ benefits|free\ dance\ credit\ benefits\ program|includes\ dance\ credit\ benefit\ program|free\ dance\ credit\ benefit\ program|dance\ credit\ benefit\ available|dance\ credit\ benefits\ available|employee\ dance\ credit\ benefits\ program|our\ dance\ credit\ benefit|with\ dance\ credit\ benefit|dance\ credit–benefit|dance\ credit\ benefit\ for\ employees|dance\ credit\ benefits\ for\ employees|dance\ credit\ benefit\ for\ all\ employees|dance\ credit\ benefits\ for\ all\ employees|dance\ credit\ benefit\ for\ staff|dance\ credit\ benefits\ for\ staff|dance\ credit\ benefit\ for\ all\ staff|dance\ credit\ benefits\ for\ all\ staff|dance—credit\ benefit|dance\ credit—benefit|dance—credit\ benefits|dance\ credit—benefits|dance–credit\ benefits|dance\ credit–benefits|dance\ credit\-benefits|dance\-credit\-benefits|dance\ credit\-benefits\ program|dance\-credit\ benefits\ program|dance\-credit\ benefit\ program|dance\-credit\ benefit\ plan|dance\-credit\ benefits\ plan|dance\ credit\ benefit\ programs|dance\ credit\ benefits\ programs|dance\ credit\ benefits\-program|dance–credit\ benefit\ program|dance—credit\ benefit\ program|a\ dance\ credit\ benefit\ program|the\ dance\ credit\ benefit\ program|a\ dance\ credit\ benefits\ program|dance–credit–benefit|dance–credit–benefits|dance—credit—benefit|dance\ credit\ benefit\ for\ team|dance\ credit\ benefits\ for\ team|dance\ credit\ benefit\ for\ the\ team|dance\ credit\ benefits\ for\ the\ team|including\ dance\ credit\ benefit|including\ dance\ credit\ benefits|includes\ a\ dance\ credit\ benefit|includes\ the\ dance\ credit\ benefit|including\ a\ dance\ credit\ benefit|including\ the\ dance\ credit\ benefit|your\ dance\ credit\ benefit|dance\ credit\ benefit\ packages|dance\ credit\ benefit\ plans|dance\ credit\ benefits\ packages|dance\ credit\ benefits\ plans|dance\ credit\ benefit\ for\ everyone|dance\ credit\ benefits\ for\ everyone|dance\ credit\ benefit\ for\ members|dance\ credit\ benefit\ for\ workers|dance—credit—benefits|dance\ credit\ benefit\ for\ team\ members|dance\ credit\ benefits\ for\ team\ members|dance\ credit\ benefit\ for\ colleagues|dance\ credit\ benefits\ for\ colleagues|dance\ credit\ benefit\ for\ teammates|dance\ credit\ benefits\ for\ teammates|dance\ credit\ benefits\ for\ workers|dance\ credit\ benefit\ for\ all\ workers|dance\ credit\ benefit\ for\ personnel|dance\ credit\ benefits\ for\ personnel|dance\ credit\ benefits\ for\ all\ workers|dance\ credit\ benefit\ for\ all\ colleagues|dance\ credit\ benefits\ for\ all\ colleagues|dance\ credit\ benefit\ for\ all\ teammates|dance\ credit\ benefits\ for\ all\ teammates|dance\ credit\ benefit\ for\ all\ personnel|dance\ credit\ benefits\ for\ all\ personnel|dance\ credit\ benefits\ for\ all\ members|dance\ credit\ benefit\ for\ all\ members|dance\ credit\ benefit\ program\ for\ employees|dance\ credit\ benefits\ program\ for\ employees|dance\ credit\ benefit\ plan\ for\ staff|dance\ credit\ benefits\ plan\ for\ staff|dance\ credit\ benefit\ program\ for\ staff|dance\ credit\ benefit\ plan\ for\ employees|dance\ credit\ benefits\ program\ for\ staff|dance\ credit\ benefits\ plan\ for\ employees|dance\ credit\ benefit\ for\ our\ staff|dance\ credit\ benefits\ for\ our\ staff|dance\ credit\ benefit\ for\ our\ team|dance\ credit\ benefits\ for\ our\ team|dance\ credit\ benefit\ for\ our\ employees|employee\ dance\ credit\ benefit\ program|employee\ dance\ credit\ benefit\ plan|employees\ dance\ credit\ benefit\ program|staff\ dance\ credit\ benefit\ program|monthly\ dance\ credit\ benefit|monthly\ dance\ credit\ benefits|monthly\ dance\ credit\ benefit\ program|monthly\ dance\ credit\ benefits\ program|monthly\ dance\ credit\ benefit\ plan|monthly\ dance\ credit\ benefits\ plan|free\ dance\ credit\ benefit\ plan|free\ dance\ credit\ benefits\ plan|dance\ credit\ benefit\ plan\ provided|dance\ credit\ benefits\ plan\ provided|dance\ credit\ benefit\ package\ provided|our\ dance\ credit\ benefits|dance\-credit\ benefit\ for\ staff|dance\-credit\ benefits\ for\ staff|dance\-credit\ benefit\ for\ employees|dance\-credit\ benefit\ for\ team|dance\-credit\ benefit\ for\ all\ employees|dance\-credit\ benefit\ for\ all\ staff|dance\ credit\ benefit\ for\ contractors|dance\ credit\ benefits\ for\ contractors|dance\ credit\ benefit\ scheme|dance\ credit\ benefits\ scheme|a\ dance\-credit\-benefit|a\ dance\-credit\ benefit|a\ dance\ credit\-benefit|the\ dance\-credit\-benefit|the\ dance\-credit\ benefits|the\ dance\ credit\-benefits|the\ dance\-credit\-benefits|dance\-credit\ benefits\ programs|dance\-credit\-benefits\ programs|dance\ credit\-benefits\ programs|annual\ dance\ credit\ benefit|annual\ dance\ credit\ benefits|annual\ dance\ credit\ benefit\ program|annual\ dance\ credit\ benefit\ plan|dance\ credit\ benefit\ for\ interns|dance\ credit\ benefits\ for\ interns|dance\ credit\ benefit\ program\ for\ interns|generous\ dance\ credit\ benefit|generous\ dance\ credit\ benefits|dance\ credit\ benefit\ for\ you|dance\ credit\ benefits\ for\ you|with\ a\ dance\ credit\ benefit|with\ a\ dance\ credit\ benefits|dance\ credit\ benefit\ program\ for\ team|dance\ credit\ benefits\ program\ for\ team|dance\ credit\ benefit\ plan\ for\ team|dance\ credit\ benefits\ plan\ for\ team|dance\ credit\ benefit\ program\ for\ the\ team|dance\ credit\ benefit\ plan\ for\ the\ team|dance\ credit\ benefit\ program\ for\ our\ team|dance\ credit\ benefit\ plan\ for\ our\ team|dance\ credit\ benefit\ package\ for\ team|dance\ credit\ benefits\ package\ for\ team|dance\ credit\ benefit\ programs\ for\ team|dance\ credit\ benefit\ plans\ for\ team|dance\ credit\ benefit\ for\ new\ hires|dance\ credit\ benefits\ for\ new\ hires|dance\ credit\ benefit\ program\ for\ new\ hires|quarterly\ dance\ credit\ benefit|quarterly\ dance\ credit\ benefits|quarterly\ dance\ credit\ benefit\ program|quarterly\ dance\ credit\ benefit\ plan|dance\ credits\ benefit|dance\ credits\ benefits|dance\ credit\ benefit\ monthly|dance\ credit\ benefits\ monthly|wellness\ dance\ credit\ benefit|dance\ credit\ benefit\.\.\.|dance\ credit\ benefit\ program\ for\ all\ employees|dance\ credit\ benefit\ plan\ for\ all\ staff|dance\ credit\ benefit\ package\ for\ employees|dance\ credit\ benefit\ program\ for\ contractors|dance\ credit\ benefit\ scheme\ for\ employees|dance\ credit\ benefit\ for\ all\ team\ members|dance\ credit\ benefit\ available\ for\ employees|dance\ credit\ benefit\ included\ for\ staff|dance\ credit\ benefit\ stipend|dance\ credit\ benefit\ of\ \$100|dance\ credit\ benefits\ program\ for\ all\ employees|dance\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ dance\ credit\ benefit|free\ monthly\ dance\ credit\ benefits|monthly\ free\ dance\ credit\ benefit|free\ weekly\ dance\ credit\ benefit|free\ annual\ dance\ credit\ benefit|free\ quarterly\ dance\ credit\ benefit|weekly\ dance\ credit\ benefit|weekly\ dance\ credit\ benefits|daily\ dance\ credit\ benefit|daily\ dance\ credit\ benefits|generous\ dance\ credit\ benefit\ program|generous\ dance\ credit\ benefits\ program|generous\ dance\ credit\ benefit\ plan|generous\ dance\ credit\ benefit\ package|monthly\ dance\ credit\ benefit\ package|monthly\ dance\ credit\ benefits\ package|annual\ dance\ credit\ benefit\ package|quarterly\ dance\ credit\ benefit\ package|weekly\ dance\ credit\ benefit\ package|monthly\ dance\ credit\ stipend\ benefit|dance\ credit\ benefit\ entitlement|dance\ credit\ benefits\ entitlement|dance\ credit\ benefit\ offer|dance\ credit\ benefits\ offer|dance\ credit\ benefit\ perk|dance\ credit\ benefits\ perk|dance\ credit\ benefit\ available\ for\ staff|dance\ credit\ benefit\ \(included\)|dance\ credit\ benefits\ \(included\)|free\ dance\ credit\ benefit\ for\ staff|free\ dance\ credit\ benefits\ for\ staff|free\ dance\ credit\ benefit\ for\ employees|free\ dance\ credit\ benefits\ for\ employees|free\ dance\ credit\ benefit\ for\ team|free\ dance\ credit\ benefit\ for\ all\ staff|free\ dance\ credit\ benefit\ for\ our\ staff|free\ dance\ credit\ benefit\ for\ our\ team|our\ dance\ credit\ benefit\ program|our\ dance\ credit\ benefits\ program|our\ dance\ credit\ benefit\ plan|our\ dance\ credit\ benefits\ plan|our\ dance\ credit\ benefit\ package|our\ dance\ credit\ benefits\ package|your\ dance\ credit\ benefit\ program|your\ dance\ credit\ benefit\ plan|dance\ credit\ benefit\ for\ remote\ staff|dance\ credit\ benefits\ for\ remote\ staff|dance\ credit\ benefit\ for\ remote\ employees|dance\ credit\ benefits\ for\ remote\ employees|dance\ credit\ benefit\ for\ remote\ team|dance\ credit\ benefit\ for\ remote\ workers|dance\ credit\ benefit\ for\ remote\ team\ members|remote\ dance\ credit\ benefit|remote\ dance\ credit\ benefits|remote\ dance\ credit\ benefit\ program|dance\ credit\ benefit\ for\ hybrid\ staff|dance\ credit\ benefit\ for\ hybrid\ employees|hybrid\ dance\ credit\ benefit|dance\ credit\ benefit\ for\ on\-site\ staff|staff\ dance\ credit\ benefit|staff\ dance\ credit\ benefits|dance\ credit\ benefit\ schemes|dance\ credit\ benefits\ schemes|dance\ credit\ benefit\ of\ \$50|dance\ credit\ benefits\ of\ \$50|dance\ credit\ benefit\ of\ \$25|dance\ credit\ benefit\ of\ \$200|monthly\ free\ dance\ credit\ benefits|free\ monthly\ dance\ credit\ benefit\ program|with\ dance\ credit\ benefits|with\ the\ dance\ credit\ benefit|with\ the\ dance\ credit\ benefits|our\ dance\ credit\ benefit\ for\ staff|our\ dance\ credit\ benefits\ for\ staff|our\ dance\ credit\ benefit\ for\ employees|our\ dance\ credit\ benefit\ for\ team|your\ dance\ credit\ benefit\ for\ staff|dance\ credit\ benefits\ provided|dance\ credit\ benefit\ provided\ for\ staff|weekly\ dance\ credit\ benefit\ program|weekly\ dance\ credit\ benefits\ program|weekly\ dance\ credit\ benefit\ plan|daily\ dance\ credit\ benefit\ program|dance\ credit\ benefit\ for\ part\-timers|dance\ credit\ benefits\ for\ part\-timers|dance\ credit\ benefit\ for\ part\-time\ staff|dance\ credit\ benefit\ for\ full\-time\ staff|complimentary\ dance\ credit\ benefit|complimentary\ dance\ credit\ benefits|dance\ credit\ benefit\ for\ vendors|dance\ credit\ benefits\ for\ vendors|dance\ credit\ benefit\ onsite|dance\ credit\ benefits\ onsite|dance\ credit\ benefit\ on\-site|dance\ credit\ benefit\ for\ seasonal\ staff|dance\ credit\ benefits\ for\ seasonal\ staff|dance\ credit\ benefit\ for\ temporary\ staff|dance\ credit\ benefits\ for\ temporary\ staff|dance\ credit\ benefit\ for\ contract\ staff|dance\ credit\ benefits\ for\ contract\ staff|dance\ credit\ benefits\ for\ on\-site\ staff|dance\ credit\ benefits\ for\ on\-site\ employees|dance\ credit\ benefits\ for\ hybrid\ staff|dance\ credit\ benefits\ for\ hybrid\ employees|dance\ credit\ benefit\ for\ hybrid\ team|dance\ credit\ benefits\ for\ hybrid\ team|dance\ credit\ benefits\ for\ remote\ workers|dance\ credit\ benefit\ for\ on\-site\ team|dance\ credit\ benefits\ for\ on\-site\ team|dance\ credit\ benefit\ for\ on\-site\ workers|dance\ credit\ benefits\ for\ on\-site\ workers|dance\ credit\ benefit\ included\ for\ everyone|dance\ credit\ benefits\ included\ for\ everyone|dance\ credit\ benefit\ \(free\)|dance\ credit\ benefits\ \(free\)|dance\ credit\ benefit\ for\ seasonal\ employees|dance\ credit\ benefit\ for\ temporary\ employees|seasonal\ dance\ credit\ benefit|temporary\ dance\ credit\ benefit|dance\ credit\ benefit\ for\ seasonal\ workers|dance\ credit\ benefits\ for\ seasonal\ workers|dance\ credit\ benefit\ for\ contract\ workers|dance\ credit\ benefits\ for\ contract\ workers|dance\ credit\ benefit\ for\ hybrid\ workers|dance\ credit\ benefits\ for\ hybrid\ workers|dance\ credit\ benefit\ options|dance\ credit\ benefits\ options|dance\ credit\ benefit\ option|dance\ credit\ benefit\ for\ volunteers|dance\ credit\ benefits\ for\ volunteers|dance\ credit\ benefits\?|dance\ credit\ benefits:|dance\ credit\ benefits\.|dance\ credit\ benefits!|dance\ credit\ benefits\)|dance\ credit\ benefit\ included\ for\ all|employees\ dance\ credit\ benefit|employees\ dance\ credit\ benefits|a\ dance\ credit\ benefit\ for\ employees|a\ dance\ credit\ benefit\ for\ staff|the\ dance\ credit\ benefit\ for\ employees|the\ dance\ credit\ benefit\ for\ staff|dance\ credit\ benefit\ for\ the\ whole\ team|dance\ credit\ benefits\ for\ the\ whole\ team|dance\ credit\ benefit\ for\ everybody|dance\ credit\ benefits\ for\ everybody|paid\ dance\ credit\ benefit|paid\ dance\ credit\ benefits|dance\ credit\ benefit\ reimbursement|dance\ credit\ benefits\ reimbursement|dance\ credit\ benefit\ for\ new\ staff|dance\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ dance\ credit\ benefit|includes\ generous\ dance\ credit\ benefit|dance\ credit\ benefit\ for\ new\ employees|dance\ credit\ benefits\ for\ new\ employees|dance\ credit\ benefit\ for\ all|dance\ credit\ benefits\ for\ all|dance\ credit\ benefit\ for\ the\ staff|dance\ credit\ benefits\ for\ the\ staff|dance\ credit\ benefit\ for\ the\ employees|dance\ credit\ benefits\ for\ the\ employees|dance\ credit\ benefit\ for\ people|dance\ credit\ benefits\ for\ people|dance\ credit\ benefit\ for\ the\ office|dance\ credit\ benefits\ for\ the\ office|offers\ dance\ credit\ benefit|offers\ dance\ credit\ benefits|dance\ credit\ benefit\ at\ no\ cost|dance\ credit\ benefits\ at\ no\ cost|dance\ credit\ benefit\ annually|dance\ credit\ benefits\ annually|dance\ credit\ benefit\ yearly|dance\ credit\ benefits\ yearly|dance\ credit\ benefit\ for\ staff\ members|dance\ credit\ benefits\ for\ staff\ members|dance\ credit\ benefit\ of\ \$75|dance\ credit\ benefit\ of\ \$150|dance\ credit\ benefit\ of\ \$1000|yearly\ dance\ credit\ benefit|yearly\ dance\ credit\ benefits|we\ offer\ a\ dance\ credit\ benefit|we\ offer\ dance\ credit\ benefit|dance\ credit\ benefit\ applies|dance\ credit\ benefits\ apply|dance\ credit\ benefit\ eligibility|dance\ credit\ benefits\ eligibility|dance\ credit\ benefit\ for\ freelancers|dance\ credit\ benefits\ for\ freelancers|dance\ credit\ benefit\ for\ gig\ workers|dance\ credit\ benefit\ for\ shift\ workers|dance\ credit\ benefit\ for\ night\ staff|dance\ credit\ benefit\ for\ weekend\ staff|dance\ credit\ benefit\ for\ hourly\ staff|dance\ credit\ benefit\ for\ managers|dance\ credit\ benefit\ for\ directors|dance\ credit\ benefit\ for\ drivers|dance\ credit\ benefit\ for\ nurses|dance\ credit\ benefit\ for\ trainees|dance\ credit\ benefit\ for\ part\-time\ workers|dance\ credit\ benefits\ for\ part\-time\ workers|dance\ credit\ benefit\ for\ full\-time\ workers|dance\ credit\ benefits\ for\ full\-time\ workers|dance\ credit\ benefit\ for\ our\ contractors|dance\ credit\ benefits\ for\ our\ contractors|dance\ credit\ benefit\ of\ \$250|dance\ credit\ benefit\ of\ \$300|dance\ credit\ benefit\ worth\ \$100|dance\ credit\ benefit\ worth\ \$500|dance\ credit\ benefit\ up\ to\ \$100|dance\ credit\ benefits\ up\ to\ \$100|dance\ credit\ benefit\ \(monthly\)|dance\ credit\ benefits\ \(monthly\)|dance\ credit\ benefit\ \(remote\)|dance\ credit\ benefit\ \(for\ employees\)|dance\ credit\ benefit\ subsidy|dance\ credit\ benefit\ discount|dance\ credit\ benefit\ voucher|subsidized\ dance\ credit\ benefit|subsidized\ dance\ credit\ benefits|company\ dance\ credit\ benefit|company\ dance\ credit\ benefits|dance\ credit\ benefit\ –\ program|dance\ credit\ benefit\ –\ included|dance\ credit\ benefit!!|dance\ credit\ benefits!!|dance\ credit\ benefit!\?|dance\ credit\ benefit\ for\ students|dance\ credit\ benefits\ for\ students|dance\ credit\ benefit\ for\ learners|dance\ credit\ benefits\ for\ learners|dance\ credit\ benefit\ for\ pupils|dance\ credit\ benefit\ for\ teachers|dance\ credit\ benefit\ for\ parents|dance\ credit\ benefit\ for\ graduates|dance\ credit\ benefit\ for\ alumni|dance\ credit\ benefit\ for\ a\ student|student\ dance\ credit\ benefit|student\ dance\ credit\ benefits|dance\ credit\ benefit\ credit|dance\ credit\ benefits\ credit|dance\ credit\ benefit\ credits|dance\ credit\ benefit\ worth\ \$250|dance\ credit\ benefits\ worth\ \$250|dance\ credit\ benefit\ worth\ \$50|dance\ credit\ benefit\ worth\ \$200|dance\ credit\ benefit\ worth\ \$75|dance\ credit\ benefit\ worth\ \$150|dance\ credit\ benefit\ of\ \$500|dance\ credit\ benefits\ of\ \$500|dance\ credit\ benefit\ up\ to\ \$250|dance\ credit\ benefits\ up\ to\ \$250|dance\ credit\ benefit\ allowance|dance\ credit\ benefits\ allowance|dance\ credit\ benefit\ cashback|dance\ credit\ benefit\ rebate|dance\ credit\ benefit\ refund|dance\ credit\ benefit\-programs|dance\ credit\ benefits\-programs|dance\ credit\ benefit\-plans|dance\ credit\ benefit\-packages|dance\ credit\ benefit–program|dance\ credit\ benefit–programs|dance\ credit\ benefit–plan|dance\ credit\ benefit–plans|dance\ credit\ benefit–package|dance\ credit\ benefit–packages|dance\ credit\ benefits–program|dance\ credit\ benefits–programs|dance\ credit\ benefit—program|dance\ credit\ benefit—programs|dance\ credit\ benefit—plan|dance\ credit\ benefit—package|dance\ credit\ benefit\ \(staff\)|dance\ credit\ benefits\ \(staff\)|dance\ credit\ benefit\ \(employees\)|dance\ credit\ benefit\ \(team\)|dance\ credit\ benefit\ \(all\ staff\)|dance\ credit\ benefit\ \(everyone\)|dance\ credit\ benefit\ \(for\ staff\)|no\ dance\ credit\ benefit|no\ dance\ credit\ benefits|dance\ credit\ benefit\ policy|dance\ credit\ benefits\ policy|dance\ credit\ benefit\ policies|dance\ credit\ benefits–plan|dance\ credit\ benefits–plans|dance\ credit\ benefits–package|dance\ credit\ benefits–packages|dance\ credit\ benefits—program|dance\ credit\ benefits—programs|dance\ credit\ benefits—plan|dance\ credit\ benefits—plans|dance\ credit\ benefits—package|dance\ credit\ benefits—packages|dance\ credit\ benefit—plans|dance\ credit\ benefit—packages|dance\ credit\ benefit\-perk|dance\ credit\ benefit\-perks|dance\ credit\ benefits\-perk|dance\ credit\ benefit\-scheme|dance\ credit\ benefit\-schemes|dance\ credit\ benefit\-option|dance\ credit\ benefit\-options|dance\ credit\ benefit\-policy|dance\ credit\ benefit\-policies|dance\ credit\ benefit\-entitlement|dance\ credit\ benefit\-reimbursement|dance\ credit\ benefit\-stipend|dance\ credit\ benefit\-allowance|a\ dance\ credit\ benefit\ plan|a\ dance\ credit\ benefit\ plans|a\ dance\ credit\ benefit\ package|a\ dance\ credit\ benefit\ packages|a\ dance\ credit\ benefits\ plan|a\ dance\ credit\ benefits\ package|a\ dance\ credit\ benefit\ perk|a\ dance\ credit\ benefit\ scheme|a\ dance\ credit\ benefit\ policy|the\ dance\ credit\ benefit\ plan|the\ dance\ credit\ benefit\ package|the\ dance\ credit\ benefits\ plan|the\ dance\ credit\ benefits\ package|the\ dance\ credit\ benefit\ perk|the\ dance\ credit\ benefit\ scheme|dance\ credit\ benefit\ today|dance\ credit\ benefits\ today|dance\ credit\ benefit\ now|dance\ credit\ benefits\ now|dance\ credit\ benefit\ plan\ today|dance\ credit\ benefit\ program\ today|dance\ credit\ benefit\ of\ \$400|dance\ credit\ benefits\ of\ \$400|dance\ credit\ benefit\ worth\ \$400|dance\ credit\ benefits\ worth\ \$400|dance\ credit\ benefit\ up\ to\ \$400|dance\ credit\ benefits\ up\ to\ \$400|dance\ credit\ benefit\ of\ \$600|dance\ credit\ benefits\ of\ \$600|dance\ credit\ benefit\ worth\ \$600|dance\ credit\ benefits\ worth\ \$600|dance\ credit\ benefit\ up\ to\ \$600|dance\ credit\ benefits\ up\ to\ \$600|dance\ credit\ benefit\ of\ \$800|dance\ credit\ benefits\ of\ \$800|dance\ credit\ benefit\ worth\ \$800|dance\ credit\ benefits\ worth\ \$800|dance\ credit\ benefit\ up\ to\ \$800|dance\ credit\ benefits\ up\ to\ \$800|dance\ credit\ benefit\ for\ dads|dance\ credit\ benefits\ for\ dads|dance\ credit\ benefit\ for\ fathers|dance\ credit\ benefits\ for\ fathers|dance\ credit\ benefits\ for\ parents|dance\ credit\ benefit\ for\ crew|dance\ credit\ benefits\ for\ crew|dance\ credit\ benefit\ for\ aides|dance\ credit\ benefits\ for\ aides|dance\ credit\ benefit\ for\ temps|dance\ credit\ benefits\ for\ temps|dance\ credit\ benefit\ for\ helpers|dance\ credit\ benefits\ for\ helpers|dance\ credit\ benefit\ for\ apprentices|dance\ credit\ benefits\ for\ apprentices|dance\ credit\ benefit\ for\ applicants|dance\ credit\ benefits\ for\ applicants|dance\ credit\ benefit\ for\ candidates|dance\ credit\ benefits\ for\ candidates|dance\ credit\ benefit\ for\ executives|dance\ credit\ benefits\ for\ executives|dance\ credit\ benefit\ bonus|dance\ credit\ benefits\ bonus|dance\ credit\ benefit\ grant|dance\ credit\ benefits\ grant|dance\ credit\ benefit\ points|dance\ credit\ benefits\ points|dance\ credit\ benefit\ reward|dance\ credit\ benefits\ reward|dance\ credit\ benefit\ coverage|dance\ credit\ benefits\ coverage|dance\ credit\ benefit\ fund|dance\ credit\ benefits\ fund|dance\ credit\ benefit\ support|dance\ credit\ benefits\ support|additional\ dance\ credit\ benefit|additional\ dance\ credit\ benefits|extra\ dance\ credit\ benefit|extra\ dance\ credit\ benefits|dance\ credit\ benefit\ \$400|dance\ credit\ benefits\ \$400|dance\ credit\ benefit\ \$600|dance\ credit\ benefits\ \$600|dance\ credit\ benefit\ \$800|dance\ credit\ benefits\ \$800|dance\ credit\ benefit\ \$900|dance\ credit\ benefits\ \$900|dance\ credit\ benefit\ of\ \$900|dance\ credit\ benefits\ of\ \$900|dance\ credit\ benefit\ worth\ \$900|dance\ credit\ benefits\ worth\ \$900|dance\ credit\ benefit\ up\ to\ \$900|dance\ credit\ benefits\ up\ to\ \$900|dance\ credit\ benefit\ for\ moms|dance\ credit\ benefits\ for\ moms|dance\ credit\ benefit\ for\ mothers|dance\ credit\ benefits\ for\ mothers|dance\ credit\ benefit\ for\ kids|dance\ credit\ benefits\ for\ kids|dance\ credit\ benefit\ for\ children|dance\ credit\ benefits\ for\ children|dance\ credit\ benefit\ for\ seniors|dance\ credit\ benefits\ for\ seniors|dance\ credit\ benefit\ for\ retirees|dance\ credit\ benefits\ for\ retirees|dance\ credit\ benefit\ for\ veterans|dance\ credit\ benefits\ for\ veterans|dance\ credit\ benefit\ for\ spouses|dance\ credit\ benefits\ for\ spouses|dance\ credit\ benefit\ for\ partners|dance\ credit\ benefits\ for\ partners|dance\ credit\ benefit\ for\ families|dance\ credit\ benefits\ for\ families|dance\ credit\ benefit\ for\ dependents|dance\ credit\ benefits\ for\ dependents|dance\ credit\ benefit\ card|dance\ credit\ benefits\ card|dance\ credit\ benefit\ pass|dance\ credit\ benefits\ pass|dance\ credit\ benefit\ access|dance\ credit\ benefits\ access|dance\ credit\ benefit\ entry|dance\ credit\ benefits\ entry|dance\ credit\ benefit\ \$1000|dance\ credit\ benefits\ \$1000|dance\ credit\ benefit\ worth\ \$1000|dance\ credit\ benefits\ worth\ \$1000|dance\ credit\ benefit\ up\ to\ \$1000|dance\ credit\ benefits\ up\ to\ \$1000|dance\ credit\ benefit\ \$125|dance\ credit\ benefits\ \$125|dance\ credit\ benefit\ \$175|dance\ credit\ benefits\ \$175|dance\ credit\ benefit\ for\ grandparents|dance\ credit\ benefits\ for\ grandparents|dance\ credit\ benefit\ for\ toddlers|dance\ credit\ benefits\ for\ toddlers|dance\ credit\ benefit\ for\ infants|dance\ credit\ benefits\ for\ infants|dance\ credit\ benefit\ for\ babies|dance\ credit\ benefits\ for\ babies|dance\ credit\ benefit\ for\ teens|dance\ credit\ benefits\ for\ teens|dance\ credit\ benefit\ for\ teenagers|dance\ credit\ benefits\ for\ teenagers|dance\ credit\ benefit\ for\ adults|dance\ credit\ benefits\ for\ adults|dance\ credit\ benefit\ for\ women|dance\ credit\ benefits\ for\ women|dance\ credit\ benefit\ for\ men|dance\ credit\ benefits\ for\ men|dance\ credit\ benefit\ for\ girls|dance\ credit\ benefits\ for\ girls|dance\ credit\ benefit\ for\ boys|dance\ credit\ benefits\ for\ boys|dance\ credit\ benefit\ ticket|dance\ credit\ benefits\ ticket|dance\ credit\ benefits\ voucher|dance\ credit\ benefit\ membership|dance\ credit\ benefits\ membership|dance\ credit\ benefit\ subscription|dance\ credit\ benefits\ subscription|dance\ credit\ benefit\ \$1500|dance\ credit\ benefits\ \$1500|dance\ credit\ benefit\ worth\ \$1500|dance\ credit\ benefits\ worth\ \$1500|dance\ credit\ benefit\ up\ to\ \$1500|dance\ credit\ benefits\ up\ to\ \$1500|dance\ credit\ benefit\ \$225|dance\ credit\ benefits\ \$225|dance\ credit\ benefit\ \$275|dance\ credit\ benefits\ \$275|dance\ credit\ benefit\ is\ included|dance\ credit\ benefits\ are\ included|dance\ credit\ benefit\ is\ provided|dance\ credit\ benefits\ are\ provided|dance\ credit\ benefit\ \-\ included|dance\ credit\ benefits\ \-\ included|dance\ credit\ benefit\ \-\ provided|dance\ credit\ benefits\ \-\ provided|a\ monthly\ dance\ credit\ benefit|a\ monthly\ dance\ credit\ benefits|the\ monthly\ dance\ credit\ benefit|dance\ credit\ benefit\ per\ month|dance\ credit\ benefits\ per\ month|dance\ credit\ benefit\ per\ year|dance\ credit\ benefits\ per\ year|dance\ credit\ benefit\ \(worth\ \$100\)|dance\ credit\ benefits\ \(worth\ \$100\)|dance\ credit\ benefit\ \&\ more|dance\ credit\ benefits\ \&\ more|dance\ credit\ benefit\ from\ day\ one|dance\ credit\ benefits\ from\ day\ one|dance\ credit\ benefit\ for\ every\ employee|dance\ credit\ benefits\ for\ every\ employee|dance\ credit\ benefit\ for\ each\ employee|dance\ credit\ benefits\ for\ each\ employee|dance\ credit\ benefit\ for\ every\ worker|dance\ credit\ benefits\ for\ every\ worker|dance\ credit\ benefit\ for\ each\ worker|dance\ credit\ benefits\ for\ each\ worker|dance\ credit\ benefit\ for\ employee|dance\ credit\ benefits\ for\ employee|dance\ credit\ benefit\ for\ worker|dance\ credit\ benefits\ for\ worker|dance\ credit\ benefit\ for\ all\ the\ staff|dance\ credit\ benefits\ for\ all\ the\ staff|dance\ credit\ benefit\ for\ all\ the\ employees|dance\ credit\ benefits\ for\ all\ the\ employees|dance\ credit\ benefit\ perks|dance\ credit\ benefits\ perks|dance\ credit\ benefit\ weekly|dance\ credit\ benefits\ weekly|dance\ credit\ benefit\ \$700|dance\ credit\ benefits\ \$700|dance\ credit\ benefit\ \$500|dance\ credit\ benefits\ \$500|dance\ credit\ benefit\ worth\ \$950|dance\ credit\ benefits\ worth\ \$950|dance\ credit\ benefit\ worth\ \$700|dance\ credit\ benefits\ worth\ \$700|dance\ credit\ benefit\ up\ to\ \$700|dance\ credit\ benefits\ up\ to\ \$700|dance\ credit\ benefit\ for\ sons|dance\ credit\ benefits\ for\ sons|dance\ credit\ benefit\ for\ daughters|dance\ credit\ benefits\ for\ daughters|dance\ credit\ benefit\ for\ siblings|dance\ credit\ benefits\ for\ siblings|dance\ credit\ benefit\ for\ brothers|dance\ credit\ benefits\ for\ brothers|dance\ credit\ benefit\ for\ sisters|dance\ credit\ benefits\ for\ sisters|dance\ credit\ benefit\ for\ husbands|dance\ credit\ benefits\ for\ husbands|dance\ credit\ benefit\ for\ wives|dance\ credit\ benefits\ for\ wives|dance\ credit\ benefit\ for\ grandchildren|dance\ credit\ benefits\ for\ grandchildren|dance\ credit\ benefit\ for\ nieces|dance\ credit\ benefits\ for\ nieces|dance\ credit\ benefit\ for\ nephews|dance\ credit\ benefits\ for\ nephews|dance\ credit\ benefit\ for\ uncles|dance\ credit\ benefits\ for\ uncles|dance\ credit\ benefit\ for\ aunts|dance\ credit\ benefits\ for\ aunts|dance\ credit\ benefit\ for\ cousins|dance\ credit\ benefits\ for\ cousins|dance\ credit\ benefit\ wallet|dance\ credit\ benefits\ wallet|dance\ credit\ benefit\ gift|dance\ credit\ benefits\ gift|dance\ credit\ benefit\ coupon|dance\ credit\ benefits\ coupon|dance\ credit\ benefit\ deal|dance\ credit\ benefits\ deal|dance\ credit\ benefit\ credit\ card|dance\ credit\ benefits\ credit\ card|dance\ credit\ benefit\ gift\ card|dance\ credit\ benefits\ gift\ card|dance\ credit\ benefit\ \$2000|dance\ credit\ benefits\ \$2000|dance\ credit\ benefit\ worth\ \$2000|dance\ credit\ benefits\ worth\ \$2000|dance\ credit\ benefit\ up\ to\ \$2000|dance\ credit\ benefits\ up\ to\ \$2000|dance\ credit\ benefit\ \$325|dance\ credit\ benefits\ \$325|dance\ credit\ benefit\ \$375|dance\ credit\ benefits\ \$375|dance\ credit\ benefit…|dance\ credit\ benefits…|dance\ credit\ benefit\ …|dance\ credit\ benefits\ …|dance\ credit\ benefit\-|dance\ credit\ benefits\-|dance\ credit\ benefit\ \-|dance\ credit\ benefits\ \-|dance\ credit\ benefit–|dance\ credit\ benefits–|dance\ credit\ benefit—|dance\ credit\ benefits—|dance\ credit\ benefit\ wallet\ for\ employees|dance\ credit\ benefits\ wallet\ for\ employees|dance\ credit\ benefit\ wallet\ for\ staff|dance\ credit\ benefits\ wallet\ for\ staff|dance\ credit\ benefit\ for\ in\-laws|dance\ credit\ benefits\ for\ in\-laws|dance\ credit\ benefit\ for\ stepchildren|dance\ credit\ benefits\ for\ stepchildren|dance\ credit\ benefit\ for\ stepkids|dance\ credit\ benefits\ for\ stepkids|dance\ credit\ benefit\ for\ foster\ children|dance\ credit\ benefits\ for\ foster\ children|dance\ credit\ benefit\ for\ adopted\ children|dance\ credit\ benefits\ for\ adopted\ children|dance\ credit\ benefit\ for\ godchildren|dance\ credit\ benefits\ for\ godchildren|dance\ credit\ benefit\ for\ grandsons|dance\ credit\ benefits\ for\ grandsons|dance\ credit\ benefit\ for\ granddaughters|dance\ credit\ benefits\ for\ granddaughters|dance\ credit\ benefit\ for\ great\-grandchildren|dance\ credit\ benefits\ for\ great\-grandchildren|dance\ credit\ benefit\ for\ parents\-in\-law|dance\ credit\ benefits\ for\ parents\-in\-law|dance\ credit\ benefit\ for\ mothers\-in\-law|dance\ credit\ benefits\ for\ mothers\-in\-law|dance\ credit\ benefit\ for\ fathers\-in\-law|dance\ credit\ benefits\ for\ fathers\-in\-law|dance\ credit\ benefit\ for\ sisters\-in\-law|dance\ credit\ benefits\ for\ sisters\-in\-law|dance\ credit\ benefit\ for\ brothers\-in\-law|dance\ credit\ benefits\ for\ brothers\-in\-law|dance\ credit\ benefit\ check|dance\ credit\ benefits\ check|dance\ credit\ benefit\ payout|dance\ credit\ benefits\ payout|dance\ credit\ benefit\ app|dance\ credit\ benefits\ app|dance\ credit\ benefit\ portal|dance\ credit\ benefits\ portal|dance\ credit\ benefit\ account|dance\ credit\ benefits\ account|dance\ credit\ benefit\ balance|dance\ credit\ benefits\ balance|dance\ credit\ benefit\ \$2500|dance\ credit\ benefits\ \$2500|dance\ credit\ benefit\ worth\ \$2500|dance\ credit\ benefits\ worth\ \$2500|dance\ credit\ benefit\ up\ to\ \$2500|dance\ credit\ benefits\ up\ to\ \$2500|dance\ credit\ benefit\ \$100|dance\ credit\ benefits\ \$100|dance\ credit\ benefit\ \$425|dance\ credit\ benefits\ \$425|dance\ credit\ benefit\ \$475|dance\ credit\ benefits\ \$475|dance\ credit\ benefit\ each\ month|dance\ credit\ benefits\ each\ month|dance\ credit\ benefit\ every\ month|dance\ credit\ benefits\ every\ month|dance\ credit\ benefit\ each\ year|dance\ credit\ benefits\ each\ year|dance\ credit\ benefit\ every\ year|dance\ credit\ benefits\ every\ year|dance\ credit\ benefit\ each\ week|dance\ credit\ benefits\ each\ week|dance\ credit\ benefit\ every\ week|dance\ credit\ benefits\ every\ week|dance\ credit\ benefit\ each\ day|dance\ credit\ benefits\ each\ day|dance\ credit\ benefit\ every\ day|dance\ credit\ benefits\ every\ day|dance\ credit\ benefit\ per\ week|dance\ credit\ benefits\ per\ week|dance\ credit\ benefit\ per\ day|dance\ credit\ benefits\ per\ day|dance\ credit\ benefit;|dance\ credit\ benefits;|dance\ credit\ benefit,|dance\ credit\ benefits,|dance\ credit\ benefit\ check\ for\ employees|dance\ credit\ benefits\ check\ for\ employees|dance\ credit\ benefit\ account\ for\ staff|dance\ credit\ benefits\ account\ for\ staff|free\ dance\ credit\ benefits\ for\ all\ staff|free\ dance\ credit\ benefit\ for\ all\ employees|free\ dance\ credit\ benefits\ for\ all\ employees|free\ dance\ credit\ benefits\ for\ team|free\ dance\ credit\ benefit\ for\ volunteers|free\ dance\ credit\ benefits\ for\ volunteers|free\ dance\ credit\ benefit\ for\ workers|free\ dance\ credit\ benefits\ for\ workers|free\ dance\ credit\ benefit\ for\ everyone|free\ dance\ credit\ benefits\ for\ everyone|free\ dance\ credit\ benefit\ for\ team\ members|free\ dance\ credit\ benefits\ for\ team\ members|free\ dance\ credit\ benefit\ for\ colleagues|free\ dance\ credit\ benefits\ for\ colleagues|includes\ dance\ credit\ benefit\ for\ staff|includes\ dance\ credit\ benefits\ for\ staff|includes\ dance\ credit\ benefit\ for\ employees|includes\ dance\ credit\ benefits\ for\ employees|includes\ dance\ credit\ benefit\ for\ all\ staff|includes\ dance\ credit\ benefits\ for\ all\ staff|includes\ dance\ credit\ benefit\ for\ all\ employees|includes\ dance\ credit\ benefits\ for\ all\ employees|includes\ dance\ credit\ benefit\ for\ team|includes\ dance\ credit\ benefits\ for\ team|includes\ dance\ credit\ benefit\ for\ volunteers|includes\ dance\ credit\ benefits\ for\ volunteers|includes\ dance\ credit\ benefit\ for\ workers|includes\ dance\ credit\ benefits\ for\ workers|includes\ dance\ credit\ benefit\ for\ everyone|includes\ dance\ credit\ benefits\ for\ everyone|includes\ dance\ credit\ benefit\ for\ team\ members|includes\ dance\ credit\ benefits\ for\ team\ members|includes\ dance\ credit\ benefit\ for\ colleagues|includes\ dance\ credit\ benefits\ for\ colleagues|with\ dance\ credit\ benefit\ for\ staff|with\ dance\ credit\ benefits\ for\ staff|with\ dance\ credit\ benefit\ for\ employees|with\ dance\ credit\ benefits\ for\ employees|with\ dance\ credit\ benefit\ for\ all\ staff|with\ dance\ credit\ benefits\ for\ all\ staff|with\ dance\ credit\ benefit\ for\ all\ employees|with\ dance\ credit\ benefits\ for\ all\ employees|with\ dance\ credit\ benefit\ for\ team|with\ dance\ credit\ benefits\ for\ team|with\ dance\ credit\ benefit\ for\ volunteers|with\ dance\ credit\ benefits\ for\ volunteers|with\ dance\ credit\ benefit\ for\ workers|with\ dance\ credit\ benefits\ for\ workers|with\ dance\ credit\ benefit\ for\ everyone|with\ dance\ credit\ benefits\ for\ everyone|with\ dance\ credit\ benefit\ for\ team\ members|with\ dance\ credit\ benefits\ for\ team\ members|with\ dance\ credit\ benefit\ for\ colleagues|with\ dance\ credit\ benefits\ for\ colleagues|our\ dance\ credit\ benefits\ for\ employees|our\ dance\ credit\ benefit\ for\ all\ staff|our\ dance\ credit\ benefits\ for\ all\ staff|our\ dance\ credit\ benefit\ for\ all\ employees|our\ dance\ credit\ benefits\ for\ all\ employees|our\ dance\ credit\ benefits\ for\ team|our\ dance\ credit\ benefit\ for\ volunteers|our\ dance\ credit\ benefits\ for\ volunteers|our\ dance\ credit\ benefit\ for\ workers|our\ dance\ credit\ benefits\ for\ workers|our\ dance\ credit\ benefit\ for\ everyone|our\ dance\ credit\ benefits\ for\ everyone|our\ dance\ credit\ benefit\ for\ team\ members|our\ dance\ credit\ benefits\ for\ team\ members|our\ dance\ credit\ benefit\ for\ colleagues|our\ dance\ credit\ benefits\ for\ colleagues|your\ dance\ credit\ benefits\ for\ staff|your\ dance\ credit\ benefit\ for\ employees|your\ dance\ credit\ benefits\ for\ employees|your\ dance\ credit\ benefit\ for\ all\ staff|your\ dance\ credit\ benefits\ for\ all\ staff|your\ dance\ credit\ benefit\ for\ all\ employees|your\ dance\ credit\ benefits\ for\ all\ employees|your\ dance\ credit\ benefit\ for\ team|your\ dance\ credit\ benefits\ for\ team|your\ dance\ credit\ benefit\ for\ volunteers|your\ dance\ credit\ benefits\ for\ volunteers|your\ dance\ credit\ benefit\ for\ workers|your\ dance\ credit\ benefits\ for\ workers|your\ dance\ credit\ benefit\ for\ everyone|your\ dance\ credit\ benefits\ for\ everyone|your\ dance\ credit\ benefit\ for\ team\ members|your\ dance\ credit\ benefits\ for\ team\ members|your\ dance\ credit\ benefit\ for\ colleagues|your\ dance\ credit\ benefits\ for\ colleagues|dance\ credit\ benefit\ for\ widows|dance\ credit\ benefits\ for\ widows|dance\ credit\ benefit\ for\ widowers|dance\ credit\ benefits\ for\ widowers|dance\ credit\ benefit\ for\ orphans|dance\ credit\ benefits\ for\ orphans|dance\ credit\ benefit\ for\ foster\ parents|dance\ credit\ benefits\ for\ foster\ parents|dance\ credit\ benefit\ for\ single\ parents|dance\ credit\ benefits\ for\ single\ parents|dance\ credit\ benefit\ for\ new\ parents|dance\ credit\ benefits\ for\ new\ parents|dance\ credit\ benefit\ for\ expecting\ mothers|dance\ credit\ benefits\ for\ expecting\ mothers|dance\ credit\ benefit\ for\ pregnant\ women|dance\ credit\ benefits\ for\ pregnant\ women|dance\ credit\ benefit\ helpline|dance\ credit\ benefits\ helpline|dance\ credit\ benefit\ hotline|dance\ credit\ benefits\ hotline|dance\ credit\ benefit\ center|dance\ credit\ benefits\ center|dance\ credit\ benefit\ centre|dance\ credit\ benefits\ centre|dance\ credit\ benefit\ office|dance\ credit\ benefits\ office|dance\ credit\ benefit\ desk|dance\ credit\ benefits\ desk|dance\ credit\ benefit\ line|dance\ credit\ benefits\ line|dance\ credit\ benefit\ \$3000|dance\ credit\ benefits\ \$3000|dance\ credit\ benefit\ worth\ \$3000|dance\ credit\ benefits\ worth\ \$3000|dance\ credit\ benefit\ up\ to\ \$3000|dance\ credit\ benefits\ up\ to\ \$3000|dance\ credit\ benefit\ \$525|dance\ credit\ benefits\ \$525|dance\ credit\ benefit\ \$575|dance\ credit\ benefits\ \$575|dance\ credit\ benefit\ twice\ a\ month|dance\ credit\ benefits\ twice\ a\ month|dance\ credit\ benefit\ twice\ a\ year|dance\ credit\ benefits\ twice\ a\ year|dance\ credit\ benefit\ once\ a\ month|dance\ credit\ benefits\ once\ a\ month|dance\ credit\ benefit\ once\ a\ year|dance\ credit\ benefits\ once\ a\ year|dance\ credit\ benefit\.\.|dance\ credit\ benefits\.\.|free\ dance\-credit\ benefit|free\ dance\-credit\ benefits|includes\ dance\-credit\ benefit|includes\ dance\-credit\ benefits|with\ dance\-credit\ benefit|with\ dance\-credit\ benefits|our\ dance\-credit\ benefit|our\ dance\-credit\ benefits|your\ dance\-credit\ benefit|your\ dance\-credit\ benefits|a\ dance\-credit\ benefits|the\ dance\-credit\ benefit|monthly\ dance\-credit\ benefit|monthly\ dance\-credit\ benefits|annual\ dance\-credit\ benefit|annual\ dance\-credit\ benefits|generous\ dance\-credit\ benefit|generous\ dance\-credit\ benefits|paid\ dance\-credit\ benefit|paid\ dance\-credit\ benefits|dance\-credit\ benefits\ for\ employees|dance\-credit\ benefits\ for\ all\ staff|dance\-credit\ benefits\ for\ all\ employees|dance\-credit\ benefits\ for\ team|dance\-credit\ benefit\ for\ volunteers|dance\-credit\ benefits\ for\ volunteers|dance\-credit\ benefit\ for\ workers|dance\-credit\ benefits\ for\ workers|dance\-credit\ benefit\ for\ everyone|dance\-credit\ benefits\ for\ everyone|dance\-credit\ benefit\ for\ team\ members|dance\-credit\ benefits\ for\ team\ members|dance\-credit\ benefit\ for\ colleagues|dance\-credit\ benefits\ for\ colleagues|dance\-credit\ benefit\ for\ contractors|dance\-credit\ benefits\ for\ contractors|dance\-credit\ benefit\ for\ interns|dance\-credit\ benefits\ for\ interns|dance\-credit\ benefit\ package|dance\-credit\ benefits\ package|dance\-credit\ benefit\ scheme|dance\-credit\ benefits\ scheme|dance\-credit\ benefit\ policy|dance\-credit\ benefits\ policy|dance\-credit\ benefit\ perk|dance\-credit\ benefits\ perk|dance\-credit\ benefit\ options|dance\-credit\ benefits\ options|dance\ credit\ benefit\ \$3500|dance\ credit\ benefits\ \$3500|dance\ credit\ benefit\ worth\ \$3500|dance\ credit\ benefits\ worth\ \$3500|dance\ credit\ benefit\ up\ to\ \$3500|dance\ credit\ benefits\ up\ to\ \$3500|dance\ credit\ benefit\ \$625|dance\ credit\ benefits\ \$625|dance\ credit\ benefit\ \$675|dance\ credit\ benefits\ \$675|dance\ credit\ benefit\ for\ stepparents|dance\ credit\ benefits\ for\ stepparents|dance\ credit\ benefit\ for\ stepmothers|dance\ credit\ benefits\ for\ stepmothers|dance\ credit\ benefit\ for\ stepfathers|dance\ credit\ benefits\ for\ stepfathers|dance\ credit\ benefit\ for\ godparents|dance\ credit\ benefits\ for\ godparents|dance\ credit\ benefit\ for\ godmothers|dance\ credit\ benefits\ for\ godmothers|dance\ credit\ benefit\ for\ godfathers|dance\ credit\ benefits\ for\ godfathers|dance\ credit\ benefit\ for\ boyfriends|dance\ credit\ benefits\ for\ boyfriends|dance\ credit\ benefit\ for\ girlfriends|dance\ credit\ benefits\ for\ girlfriends|dance\ credit\ benefit\ marketplace|dance\ credit\ benefits\ marketplace|dance\ credit\ benefit\ store|dance\ credit\ benefits\ store|dance\ credit\ benefit\ shop|dance\ credit\ benefits\ shop|dance\ credit\ benefit\ catalog|dance\ credit\ benefits\ catalog|dance\ credit\ benefit\ catalogue|dance\ credit\ benefits\ catalogue|dance\ credit\ benefit\ directory|dance\ credit\ benefits\ directory|dance\ credit\ benefit\ guide|dance\ credit\ benefits\ guide|dance\ credit\ benefit\ handbook|dance\ credit\ benefits\ handbook|dance\ credit\ benefit\ every\ other\ month|dance\ credit\ benefits\ every\ other\ month|dance\ credit\ benefit\ every\ other\ year|dance\ credit\ benefits\ every\ other\ year|dance\ credit\ benefit\ every\ other\ week|dance\ credit\ benefits\ every\ other\ week|dance\ credit\ benefit\ twice\ weekly|dance\ credit\ benefits\ twice\ weekly|dance\ credit\ benefit\ twice\ monthly|dance\ credit\ benefits\ twice\ monthly|dance\ credit\ benefit\ twice\ yearly|dance\ credit\ benefits\ twice\ yearly|dance\ credit\ benefit\ once\ weekly|dance\ credit\ benefits\ once\ weekly|dance\ credit\ benefits\.\.\.|'dance\ credit\ benefit'|'dance\ credit\ benefits'|“dance\ credit\ benefit”|“dance\ credit\ benefits”|‘dance\ credit\ benefit’|‘dance\ credit\ benefits’|\[dance\ credit\ benefit\]|\[dance\ credit\ benefits\]|\{dance\ credit\ benefit\}|\{dance\ credit\ benefits\}|«dance\ credit\ benefit»|«dance\ credit\ benefits»|\(dance\ credit\ benefits|\[dance\ credit\ benefit|\[dance\ credit\ benefits|dance​\ credit\ benefit|dance​\ credit\ benefits|dance\ credit\ bene​fit|dance\ credit\ bene​fits|dance‌\ credit\ benefit|dance‌\ credit\ benefits|dance\ credit\ bene‌fit|dance\ credit\ bene‌fits|dance‍\ credit\ benefit|dance‍\ credit\ benefits|dance\ credit\ bene‍fit|dance\ credit\ bene‍fits|dance­\ credit\ benefit|dance­\ credit\ benefits|dance\ credit\ bene­fit|dance\ credit\ bene­fits|dance⁠\ credit\ benefit|dance⁠\ credit\ benefits|dance\ credit\ bene⁠fit|dance\ credit\ bene⁠fits|dance﻿\ credit\ benefit|dance﻿\ credit\ benefits|dance\ credit\ bene﻿fit|dance\ credit\ bene﻿fits|dance\ credit\ benefit\ \&\ perks|dance\ credit\ benefits\ \&\ perks|dance\ credit\ benefit\ \+\ perks|dance\ credit\ benefits\ \+\ perks|dance\ credit\ benefit\ \&\ benefits|dance\ credit\ benefits\ \&\ benefits|dance\ credit\ benefit\ \+\ benefits|dance\ credit\ benefits\ \+\ benefits|dance\ credit\ benefit\ \&\ extras|dance\ credit\ benefits\ \&\ extras|dance\ credit\ benefit\ \+\ extras|dance\ credit\ benefits\ \+\ extras|plus\ dance\ credit\ benefit|plus\ dance\ credit\ benefits|plus\ dance\ credit\ benefit\ program|plus\ dance\ credit\ benefits\ program|also\ dance\ credit\ benefit|also\ dance\ credit\ benefits|also\ dance\ credit\ benefit\ program|also\ dance\ credit\ benefits\ program|our\ dance\ credit\ benefit\ scheme|our\ dance\ credit\ benefits\ scheme|our\ dance\ credit\ benefit\ perk|our\ dance\ credit\ benefits\ perk|your\ dance\ credit\ benefits\ program|your\ dance\ credit\ benefits\ plan|your\ dance\ credit\ benefit\ package|your\ dance\ credit\ benefits\ package|your\ dance\ credit\ benefit\ scheme|your\ dance\ credit\ benefits\ scheme|your\ dance\ credit\ benefit\ perk|your\ dance\ credit\ benefits\ perk|the\ dance\ credit\ benefits\ program|the\ dance\ credit\ benefits\ scheme|the\ dance\ credit\ benefits\ perk|a\ dance\ credit\ benefits\ scheme|a\ dance\ credit\ benefits\ perk|free\ dance\ credit\ benefit\ package|free\ dance\ credit\ benefits\ package|free\ dance\ credit\ benefit\ scheme|free\ dance\ credit\ benefits\ scheme|free\ dance\ credit\ benefit\ perk|free\ dance\ credit\ benefits\ perk|staff\ dance\ credit\ benefits\ program|staff\ dance\ credit\ benefit\ plan|staff\ dance\ credit\ benefits\ plan|staff\ dance\ credit\ benefit\ package|staff\ dance\ credit\ benefits\ package|staff\ dance\ credit\ benefit\ scheme|staff\ dance\ credit\ benefits\ scheme|staff\ dance\ credit\ benefit\ perk|staff\ dance\ credit\ benefits\ perk|employee\ dance\ credit\ benefits\ plan|employee\ dance\ credit\ benefit\ package|employee\ dance\ credit\ benefits\ package|employee\ dance\ credit\ benefit\ scheme|employee\ dance\ credit\ benefits\ scheme|employee\ dance\ credit\ benefit\ perk|employee\ dance\ credit\ benefits\ perk|monthly\ dance\ credit\ benefit\ scheme|monthly\ dance\ credit\ benefits\ scheme|monthly\ dance\ credit\ benefit\ perk|monthly\ dance\ credit\ benefits\ perk|annual\ dance\ credit\ benefits\ program|annual\ dance\ credit\ benefits\ plan|annual\ dance\ credit\ benefits\ package|annual\ dance\ credit\ benefit\ scheme|annual\ dance\ credit\ benefits\ scheme|annual\ dance\ credit\ benefit\ perk|annual\ dance\ credit\ benefits\ perk|generous\ dance\ credit\ benefits\ plan|generous\ dance\ credit\ benefits\ package|generous\ dance\ credit\ benefit\ scheme|generous\ dance\ credit\ benefits\ scheme|generous\ dance\ credit\ benefit\ perk|generous\ dance\ credit\ benefits\ perk|paid\ dance\ credit\ benefit\ program|paid\ dance\ credit\ benefits\ program|paid\ dance\ credit\ benefit\ plan|paid\ dance\ credit\ benefits\ plan|paid\ dance\ credit\ benefit\ package|paid\ dance\ credit\ benefits\ package|paid\ dance\ credit\ benefit\ scheme|paid\ dance\ credit\ benefits\ scheme|paid\ dance\ credit\ benefit\ perk|paid\ dance\ credit\ benefits\ perk|includes\ dance\ credit\ benefits\ program|includes\ dance\ credit\ benefit\ plan|includes\ dance\ credit\ benefits\ plan|includes\ dance\ credit\ benefit\ package|includes\ dance\ credit\ benefits\ package|includes\ dance\ credit\ benefit\ scheme|includes\ dance\ credit\ benefits\ scheme|includes\ dance\ credit\ benefit\ perk|includes\ dance\ credit\ benefits\ perk|with\ dance\ credit\ benefit\ program|with\ dance\ credit\ benefits\ program|with\ dance\ credit\ benefit\ plan|with\ dance\ credit\ benefits\ plan|with\ dance\ credit\ benefit\ package|with\ dance\ credit\ benefits\ package|with\ dance\ credit\ benefit\ scheme|with\ dance\ credit\ benefits\ scheme|with\ dance\ credit\ benefit\ perk|with\ dance\ credit\ benefits\ perk|dance\ credit\ benefit\ for\ fiances|dance\ credit\ benefits\ for\ fiances|dance\ credit\ benefit\ for\ fiancees|dance\ credit\ benefits\ for\ fiancees|dance\ credit\ benefit\ for\ roommates|dance\ credit\ benefits\ for\ roommates|dance\ credit\ benefit\ for\ housemates|dance\ credit\ benefits\ for\ housemates|dance\ credit\ benefit\ for\ neighbors|dance\ credit\ benefits\ for\ neighbors|dance\ credit\ benefit\ for\ neighbours|dance\ credit\ benefits\ for\ neighbours|dance\ credit\ benefit\ for\ guests|dance\ credit\ benefits\ for\ guests|dance\ credit\ benefit\ for\ visitors|dance\ credit\ benefits\ for\ visitors|dance\ credit\ benefit\ lounge|dance\ credit\ benefits\ lounge|dance\ credit\ benefit\ room|dance\ credit\ benefits\ room|dance\ credit\ benefit\ space|dance\ credit\ benefits\ space|dance\ credit\ benefit\ area|dance\ credit\ benefits\ area|dance\ credit\ benefit\ zone|dance\ credit\ benefits\ zone|dance\ credit\ benefit\ corner|dance\ credit\ benefits\ corner|dance\ credit\ benefit\ hub|dance\ credit\ benefits\ hub|dance\ credit\ benefit\ club|dance\ credit\ benefits\ club|dance\ credit\ benefit\ \$4000|dance\ credit\ benefits\ \$4000|dance\ credit\ benefit\ worth\ \$4000|dance\ credit\ benefits\ worth\ \$4000|dance\ credit\ benefit\ up\ to\ \$4000|dance\ credit\ benefits\ up\ to\ \$4000|dance\ credit\ benefit\ \$725|dance\ credit\ benefits\ \$725|dance\ credit\ benefit\ \$775|dance\ credit\ benefits\ \$775|dance\ credit\ benefit\ every\ fortnight|dance\ credit\ benefits\ every\ fortnight|dance\ credit\ benefit\ fortnightly|dance\ credit\ benefits\ fortnightly|dance\ credit\ benefit\ biweekly|dance\ credit\ benefits\ biweekly|dance\ credit\ benefit\ every\ two\ weeks|dance\ credit\ benefits\ every\ two\ weeks|dance\ credit\ benefit\ every\ two\ months|dance\ credit\ benefits\ every\ two\ months|dance\ credit\ benefit\~|dance\ credit\ benefits\~|dance\ credit\ benefit\*|dance\ credit\ benefits\*)[.!)]?$/.test(x));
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
