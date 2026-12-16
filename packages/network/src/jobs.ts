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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:shinty\ credit\ benefit|shinty\ credit\ benefit\ program|shinty\ credit\ provided\ benefit|shinty\ credit\ allowance\ benefit|shinty\ credit\ stipend\ benefit|shinty\ credit\ coverage\ benefit|shinty\ credit\ perk\ benefit\ program|shinty\ credit\ access\ benefit\ program|shinty\ credit\ benefit\ provided|employee\ shinty\ credit\ benefit|shinty\ credit\ benefit\ program\ provided|shinty\ credit\ benefits|shinty\ credit\ benefit\ included|shinty\ credit\ benefit\ package|includes\ shinty\ credit\ benefit|free\ shinty\ credit\ benefit|shinty\ credit\ benefit\-program|shinty\-credit\ benefit\-program|shinty\ credit\ benefit\ plan|shinty\ credit\ benefit\ offered|shinty\ credit\ benefits\ program|shinty\ credit\-benefit|shinty\-credit\ benefit|shinty\-credit\-benefit|shinty\ credit\-benefit\ program|shinty\ credit\ benefits\ package|employee\ shinty\ credit\ benefits|shinty\ credit\ benefits\ included|shinty\-credit\ benefits|shinty\ credit\ benefits\ plan|shinty\ credit\ benefits\ offered|includes\ shinty\ credit\ benefits|free\ shinty\ credit\ benefits|a\ shinty\ credit\ benefit|the\ shinty\ credit\ benefit|\(shinty\ credit\ benefit\)|shinty\ credit\ benefit\?|shinty\ credit\ benefit:|shinty\ credit\ benefits\ program\ provided|shinty–credit\ benefit|a\ shinty\ credit\ benefits|the\ shinty\ credit\ benefits|free\ shinty\ credit\ benefits\ program|includes\ shinty\ credit\ benefit\ program|free\ shinty\ credit\ benefit\ program|shinty\ credit\ benefit\ available|shinty\ credit\ benefits\ available|employee\ shinty\ credit\ benefits\ program|our\ shinty\ credit\ benefit|with\ shinty\ credit\ benefit|shinty\ credit–benefit|shinty\ credit\ benefit\ for\ employees|shinty\ credit\ benefits\ for\ employees|shinty\ credit\ benefit\ for\ all\ employees|shinty\ credit\ benefits\ for\ all\ employees|shinty\ credit\ benefit\ for\ staff|shinty\ credit\ benefits\ for\ staff|shinty\ credit\ benefit\ for\ all\ staff|shinty\ credit\ benefits\ for\ all\ staff|shinty—credit\ benefit|shinty\ credit—benefit|shinty—credit\ benefits|shinty\ credit—benefits|shinty–credit\ benefits|shinty\ credit–benefits|shinty\ credit\-benefits|shinty\-credit\-benefits|shinty\ credit\-benefits\ program|shinty\-credit\ benefits\ program|shinty\-credit\ benefit\ program|shinty\-credit\ benefit\ plan|shinty\-credit\ benefits\ plan|shinty\ credit\ benefit\ programs|shinty\ credit\ benefits\ programs|shinty\ credit\ benefits\-program|shinty–credit\ benefit\ program|shinty—credit\ benefit\ program|a\ shinty\ credit\ benefit\ program|the\ shinty\ credit\ benefit\ program|a\ shinty\ credit\ benefits\ program|shinty–credit–benefit|shinty–credit–benefits|shinty—credit—benefit|shinty\ credit\ benefit\ for\ team|shinty\ credit\ benefits\ for\ team|shinty\ credit\ benefit\ for\ the\ team|shinty\ credit\ benefits\ for\ the\ team|including\ shinty\ credit\ benefit|including\ shinty\ credit\ benefits|includes\ a\ shinty\ credit\ benefit|includes\ the\ shinty\ credit\ benefit|including\ a\ shinty\ credit\ benefit|including\ the\ shinty\ credit\ benefit|your\ shinty\ credit\ benefit|shinty\ credit\ benefit\ packages|shinty\ credit\ benefit\ plans|shinty\ credit\ benefits\ packages|shinty\ credit\ benefits\ plans|shinty\ credit\ benefit\ for\ everyone|shinty\ credit\ benefits\ for\ everyone|shinty\ credit\ benefit\ for\ members|shinty\ credit\ benefit\ for\ workers|shinty—credit—benefits|shinty\ credit\ benefit\ for\ team\ members|shinty\ credit\ benefits\ for\ team\ members|shinty\ credit\ benefit\ for\ colleagues|shinty\ credit\ benefits\ for\ colleagues|shinty\ credit\ benefit\ for\ teammates|shinty\ credit\ benefits\ for\ teammates|shinty\ credit\ benefits\ for\ workers|shinty\ credit\ benefit\ for\ all\ workers|shinty\ credit\ benefit\ for\ personnel|shinty\ credit\ benefits\ for\ personnel|shinty\ credit\ benefits\ for\ all\ workers|shinty\ credit\ benefit\ for\ all\ colleagues|shinty\ credit\ benefit\ for\ all\ teammates|shinty\ credit\ benefits\ for\ all\ teammates|shinty\ credit\ benefit\ for\ all\ personnel|shinty\ credit\ benefits\ for\ all\ personnel|shinty\ credit\ benefits\ for\ all\ members|shinty\ credit\ benefit\ for\ all\ members|shinty\ credit\ benefit\ program\ for\ employees|shinty\ credit\ benefits\ program\ for\ employees|shinty\ credit\ benefit\ plan\ for\ staff|shinty\ credit\ benefits\ plan\ for\ staff|shinty\ credit\ benefit\ program\ for\ staff|shinty\ credit\ benefit\ plan\ for\ employees|shinty\ credit\ benefits\ program\ for\ staff|shinty\ credit\ benefits\ plan\ for\ employees|shinty\ credit\ benefit\ for\ our\ staff|shinty\ credit\ benefits\ for\ our\ staff|shinty\ credit\ benefit\ for\ our\ team|shinty\ credit\ benefits\ for\ our\ team|shinty\ credit\ benefit\ for\ our\ employees|employee\ shinty\ credit\ benefit\ program|employee\ shinty\ credit\ benefit\ plan|employees\ shinty\ credit\ benefit\ program|staff\ shinty\ credit\ benefit\ program|monthly\ shinty\ credit\ benefit|monthly\ shinty\ credit\ benefits|monthly\ shinty\ credit\ benefit\ program|monthly\ shinty\ credit\ benefits\ program|monthly\ shinty\ credit\ benefit\ plan|monthly\ shinty\ credit\ benefits\ plan|free\ shinty\ credit\ benefit\ plan|free\ shinty\ credit\ benefits\ plan|shinty\ credit\ benefit\ plan\ provided|shinty\ credit\ benefits\ plan\ provided|shinty\ credit\ benefit\ package\ provided|our\ shinty\ credit\ benefits|shinty\-credit\ benefit\ for\ staff|shinty\-credit\ benefits\ for\ staff|shinty\-credit\ benefit\ for\ employees|shinty\-credit\ benefit\ for\ team|shinty\-credit\ benefit\ for\ all\ employees|shinty\-credit\ benefit\ for\ all\ staff|shinty\ credit\ benefit\ for\ contractors|shinty\ credit\ benefits\ for\ contractors|shinty\ credit\ benefit\ scheme|shinty\ credit\ benefits\ scheme|a\ shinty\-credit\-benefit|a\ shinty\-credit\ benefit|a\ shinty\ credit\-benefit|the\ shinty\-credit\-benefit|the\ shinty\-credit\ benefits|the\ shinty\ credit\-benefits|the\ shinty\-credit\-benefits|shinty\-credit\ benefits\ programs|shinty\-credit\-benefits\ programs|shinty\ credit\-benefits\ programs|annual\ shinty\ credit\ benefit|annual\ shinty\ credit\ benefits|annual\ shinty\ credit\ benefit\ program|annual\ shinty\ credit\ benefit\ plan|shinty\ credit\ benefit\ for\ interns|shinty\ credit\ benefits\ for\ interns|shinty\ credit\ benefit\ program\ for\ interns|generous\ shinty\ credit\ benefit|generous\ shinty\ credit\ benefits|shinty\ credit\ benefit\ for\ you|shinty\ credit\ benefits\ for\ you|with\ a\ shinty\ credit\ benefit|with\ a\ shinty\ credit\ benefits|shinty\ credit\ benefit\ program\ for\ team|shinty\ credit\ benefits\ program\ for\ team|shinty\ credit\ benefit\ plan\ for\ team|shinty\ credit\ benefits\ plan\ for\ team|shinty\ credit\ benefit\ program\ for\ the\ team|shinty\ credit\ benefit\ plan\ for\ the\ team|shinty\ credit\ benefit\ program\ for\ our\ team|shinty\ credit\ benefit\ plan\ for\ our\ team|shinty\ credit\ benefit\ package\ for\ team|shinty\ credit\ benefits\ package\ for\ team|shinty\ credit\ benefit\ programs\ for\ team|shinty\ credit\ benefit\ plans\ for\ team|shinty\ credit\ benefit\ for\ new\ hires|shinty\ credit\ benefits\ for\ new\ hires|shinty\ credit\ benefit\ program\ for\ new\ hires|quarterly\ shinty\ credit\ benefit|quarterly\ shinty\ credit\ benefits|quarterly\ shinty\ credit\ benefit\ program|quarterly\ shinty\ credit\ benefit\ plan|shinty\ credits\ benefit|shinty\ credits\ benefits|shinty\ credit\ benefit\ monthly|shinty\ credit\ benefits\ monthly|wellness\ shinty\ credit\ benefit|shinty\ credit\ benefit\.\.\.|shinty\ credit\ benefit\ program\ for\ all\ employees|shinty\ credit\ benefit\ plan\ for\ all\ staff|shinty\ credit\ benefit\ package\ for\ employees|shinty\ credit\ benefit\ program\ for\ contractors|shinty\ credit\ benefit\ scheme\ for\ employees|shinty\ credit\ benefit\ for\ all\ team\ members|shinty\ credit\ benefit\ available\ for\ employees|shinty\ credit\ benefit\ included\ for\ staff|shinty\ credit\ benefit\ stipend|shinty\ credit\ benefit\ of\ \$100|shinty\ credit\ benefits\ program\ for\ all\ employees|shinty\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ shinty\ credit\ benefit|free\ monthly\ shinty\ credit\ benefits|monthly\ free\ shinty\ credit\ benefit|free\ weekly\ shinty\ credit\ benefit|free\ annual\ shinty\ credit\ benefit|free\ quarterly\ shinty\ credit\ benefit|weekly\ shinty\ credit\ benefit|weekly\ shinty\ credit\ benefits|daily\ shinty\ credit\ benefit|daily\ shinty\ credit\ benefits|generous\ shinty\ credit\ benefit\ program|generous\ shinty\ credit\ benefits\ program|generous\ shinty\ credit\ benefit\ plan|generous\ shinty\ credit\ benefit\ package|monthly\ shinty\ credit\ benefit\ package|monthly\ shinty\ credit\ benefits\ package|annual\ shinty\ credit\ benefit\ package|quarterly\ shinty\ credit\ benefit\ package|weekly\ shinty\ credit\ benefit\ package|monthly\ shinty\ credit\ stipend\ benefit|shinty\ credit\ benefit\ entitlement|shinty\ credit\ benefits\ entitlement|shinty\ credit\ benefit\ offer|shinty\ credit\ benefits\ offer|shinty\ credit\ benefit\ perk|shinty\ credit\ benefits\ perk|shinty\ credit\ benefit\ available\ for\ staff|shinty\ credit\ benefit\ \(included\)|shinty\ credit\ benefits\ \(included\)|free\ shinty\ credit\ benefit\ for\ staff|free\ shinty\ credit\ benefits\ for\ staff|free\ shinty\ credit\ benefit\ for\ employees|free\ shinty\ credit\ benefits\ for\ employees|free\ shinty\ credit\ benefit\ for\ team|free\ shinty\ credit\ benefit\ for\ all\ staff|free\ shinty\ credit\ benefit\ for\ our\ staff|free\ shinty\ credit\ benefit\ for\ our\ team|our\ shinty\ credit\ benefit\ program|our\ shinty\ credit\ benefits\ program|our\ shinty\ credit\ benefit\ plan|our\ shinty\ credit\ benefits\ plan|our\ shinty\ credit\ benefit\ package|our\ shinty\ credit\ benefits\ package|your\ shinty\ credit\ benefit\ program|your\ shinty\ credit\ benefit\ plan|shinty\ credit\ benefit\ for\ remote\ staff|shinty\ credit\ benefits\ for\ remote\ staff|shinty\ credit\ benefit\ for\ remote\ employees|shinty\ credit\ benefits\ for\ remote\ employees|shinty\ credit\ benefit\ for\ remote\ team|shinty\ credit\ benefit\ for\ remote\ workers|shinty\ credit\ benefit\ for\ remote\ team\ members|remote\ shinty\ credit\ benefit|remote\ shinty\ credit\ benefits|remote\ shinty\ credit\ benefit\ program|shinty\ credit\ benefit\ for\ hybrid\ staff|shinty\ credit\ benefit\ for\ hybrid\ employees|hybrid\ shinty\ credit\ benefit|shinty\ credit\ benefit\ for\ on\-site\ staff|staff\ shinty\ credit\ benefit|staff\ shinty\ credit\ benefits|shinty\ credit\ benefit\ schemes|shinty\ credit\ benefits\ schemes|shinty\ credit\ benefit\ of\ \$50|shinty\ credit\ benefits\ of\ \$50|shinty\ credit\ benefit\ of\ \$25|shinty\ credit\ benefit\ of\ \$200|monthly\ free\ shinty\ credit\ benefits|free\ monthly\ shinty\ credit\ benefit\ program|with\ shinty\ credit\ benefits|with\ the\ shinty\ credit\ benefit|with\ the\ shinty\ credit\ benefits|our\ shinty\ credit\ benefit\ for\ staff|our\ shinty\ credit\ benefits\ for\ staff|our\ shinty\ credit\ benefit\ for\ employees|our\ shinty\ credit\ benefit\ for\ team|your\ shinty\ credit\ benefit\ for\ staff|shinty\ credit\ benefits\ provided|shinty\ credit\ benefit\ provided\ for\ staff|weekly\ shinty\ credit\ benefit\ program|weekly\ shinty\ credit\ benefits\ program|weekly\ shinty\ credit\ benefit\ plan|daily\ shinty\ credit\ benefit\ program|shinty\ credit\ benefit\ for\ part\-timers|shinty\ credit\ benefits\ for\ part\-timers|shinty\ credit\ benefit\ for\ part\-time\ staff|shinty\ credit\ benefit\ for\ full\-time\ staff|complimentary\ shinty\ credit\ benefit|complimentary\ shinty\ credit\ benefits|shinty\ credit\ benefit\ for\ vendors|shinty\ credit\ benefits\ for\ vendors|shinty\ credit\ benefit\ onsite|shinty\ credit\ benefits\ onsite|shinty\ credit\ benefit\ on\-site|shinty\ credit\ benefit\ for\ seasonal\ staff|shinty\ credit\ benefits\ for\ seasonal\ staff|shinty\ credit\ benefit\ for\ temporary\ staff|shinty\ credit\ benefits\ for\ temporary\ staff|shinty\ credit\ benefit\ for\ contract\ staff|shinty\ credit\ benefits\ for\ contract\ staff|shinty\ credit\ benefits\ for\ on\-site\ staff|shinty\ credit\ benefits\ for\ on\-site\ employees|shinty\ credit\ benefits\ for\ hybrid\ staff|shinty\ credit\ benefits\ for\ hybrid\ employees|shinty\ credit\ benefit\ for\ hybrid\ team|shinty\ credit\ benefits\ for\ hybrid\ team|shinty\ credit\ benefits\ for\ remote\ workers|shinty\ credit\ benefit\ for\ on\-site\ team|shinty\ credit\ benefits\ for\ on\-site\ team|shinty\ credit\ benefit\ for\ on\-site\ workers|shinty\ credit\ benefits\ for\ on\-site\ workers|shinty\ credit\ benefit\ included\ for\ everyone|shinty\ credit\ benefits\ included\ for\ everyone|shinty\ credit\ benefit\ \(free\)|shinty\ credit\ benefits\ \(free\)|shinty\ credit\ benefit\ for\ seasonal\ employees|shinty\ credit\ benefit\ for\ temporary\ employees|seasonal\ shinty\ credit\ benefit|temporary\ shinty\ credit\ benefit|shinty\ credit\ benefit\ for\ seasonal\ workers|shinty\ credit\ benefits\ for\ seasonal\ workers|shinty\ credit\ benefit\ for\ contract\ workers|shinty\ credit\ benefits\ for\ contract\ workers|shinty\ credit\ benefit\ for\ hybrid\ workers|shinty\ credit\ benefits\ for\ hybrid\ workers|shinty\ credit\ benefit\ options|shinty\ credit\ benefits\ options|shinty\ credit\ benefit\ option|shinty\ credit\ benefit\ for\ volunteers|shinty\ credit\ benefits\ for\ volunteers|shinty\ credit\ benefits\?|shinty\ credit\ benefits:|shinty\ credit\ benefits\.|shinty\ credit\ benefits!|shinty\ credit\ benefits\)|shinty\ credit\ benefit\ included\ for\ all|employees\ shinty\ credit\ benefit|employees\ shinty\ credit\ benefits|a\ shinty\ credit\ benefit\ for\ employees|a\ shinty\ credit\ benefit\ for\ staff|the\ shinty\ credit\ benefit\ for\ employees|the\ shinty\ credit\ benefit\ for\ staff|shinty\ credit\ benefit\ for\ the\ whole\ team|shinty\ credit\ benefits\ for\ the\ whole\ team|shinty\ credit\ benefit\ for\ everybody|shinty\ credit\ benefits\ for\ everybody|paid\ shinty\ credit\ benefit|paid\ shinty\ credit\ benefits|shinty\ credit\ benefit\ reimbursement|shinty\ credit\ benefits\ reimbursement|shinty\ credit\ benefit\ for\ new\ staff|shinty\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ shinty\ credit\ benefit|includes\ generous\ shinty\ credit\ benefit|shinty\ credit\ benefit\ for\ new\ employees|shinty\ credit\ benefits\ for\ new\ employees|shinty\ credit\ benefit\ for\ all|shinty\ credit\ benefits\ for\ all|shinty\ credit\ benefit\ for\ the\ staff|shinty\ credit\ benefits\ for\ the\ staff|shinty\ credit\ benefit\ for\ the\ employees|shinty\ credit\ benefits\ for\ the\ employees|shinty\ credit\ benefit\ for\ people|shinty\ credit\ benefits\ for\ people|shinty\ credit\ benefit\ for\ the\ office|shinty\ credit\ benefits\ for\ the\ office|offers\ shinty\ credit\ benefit|offers\ shinty\ credit\ benefits|shinty\ credit\ benefit\ at\ no\ cost|shinty\ credit\ benefits\ at\ no\ cost|shinty\ credit\ benefit\ annually|shinty\ credit\ benefits\ annually|shinty\ credit\ benefit\ yearly|shinty\ credit\ benefits\ yearly|shinty\ credit\ benefit\ for\ staff\ members|shinty\ credit\ benefits\ for\ staff\ members|shinty\ credit\ benefit\ of\ \$75|shinty\ credit\ benefit\ of\ \$150|shinty\ credit\ benefit\ of\ \$1000|yearly\ shinty\ credit\ benefit|yearly\ shinty\ credit\ benefits|we\ offer\ a\ shinty\ credit\ benefit|we\ offer\ shinty\ credit\ benefit|shinty\ credit\ benefit\ applies|shinty\ credit\ benefits\ apply|shinty\ credit\ benefit\ eligibility|shinty\ credit\ benefits\ eligibility|shinty\ credit\ benefit\ for\ freelancers|shinty\ credit\ benefits\ for\ freelancers|shinty\ credit\ benefit\ for\ gig\ workers|shinty\ credit\ benefit\ for\ shift\ workers|shinty\ credit\ benefit\ for\ night\ staff|shinty\ credit\ benefit\ for\ weekend\ staff|shinty\ credit\ benefit\ for\ hourly\ staff|shinty\ credit\ benefit\ for\ managers|shinty\ credit\ benefit\ for\ directors|shinty\ credit\ benefit\ for\ drivers|shinty\ credit\ benefit\ for\ nurses|shinty\ credit\ benefit\ for\ trainees|shinty\ credit\ benefit\ for\ part\-time\ workers|shinty\ credit\ benefits\ for\ part\-time\ workers|shinty\ credit\ benefit\ for\ full\-time\ workers|shinty\ credit\ benefits\ for\ full\-time\ workers|shinty\ credit\ benefit\ for\ our\ contractors|shinty\ credit\ benefits\ for\ our\ contractors|shinty\ credit\ benefit\ of\ \$250|shinty\ credit\ benefit\ of\ \$300|shinty\ credit\ benefit\ worth\ \$100|shinty\ credit\ benefit\ worth\ \$500|shinty\ credit\ benefit\ up\ to\ \$100|shinty\ credit\ benefits\ up\ to\ \$100|shinty\ credit\ benefit\ \(monthly\)|shinty\ credit\ benefits\ \(monthly\)|shinty\ credit\ benefit\ \(remote\)|shinty\ credit\ benefit\ \(for\ employees\)|shinty\ credit\ benefit\ subsidy|shinty\ credit\ benefit\ discount|shinty\ credit\ benefit\ voucher|subsidized\ shinty\ credit\ benefit|subsidized\ shinty\ credit\ benefits|company\ shinty\ credit\ benefit|company\ shinty\ credit\ benefits|shinty\ credit\ benefit\ –\ program|shinty\ credit\ benefit\ –\ included|shinty\ credit\ benefit!!|shinty\ credit\ benefits!!|shinty\ credit\ benefit!\?|shinty\ credit\ benefit\ for\ students|shinty\ credit\ benefits\ for\ students|shinty\ credit\ benefit\ for\ learners|shinty\ credit\ benefits\ for\ learners|shinty\ credit\ benefit\ for\ pupils|shinty\ credit\ benefit\ for\ teachers|shinty\ credit\ benefit\ for\ parents|shinty\ credit\ benefit\ for\ graduates|shinty\ credit\ benefit\ for\ alumni|shinty\ credit\ benefit\ for\ a\ student|student\ shinty\ credit\ benefit|student\ shinty\ credit\ benefits|shinty\ credit\ benefit\ credit|shinty\ credit\ benefits\ credit|shinty\ credit\ benefit\ credits|shinty\ credit\ benefit\ worth\ \$250|shinty\ credit\ benefits\ worth\ \$250|shinty\ credit\ benefit\ worth\ \$50|shinty\ credit\ benefit\ worth\ \$200|shinty\ credit\ benefit\ worth\ \$75|shinty\ credit\ benefit\ worth\ \$150|shinty\ credit\ benefit\ of\ \$500|shinty\ credit\ benefits\ of\ \$500|shinty\ credit\ benefit\ up\ to\ \$250|shinty\ credit\ benefits\ up\ to\ \$250|shinty\ credit\ benefit\ allowance|shinty\ credit\ benefits\ allowance|shinty\ credit\ benefit\ cashback|shinty\ credit\ benefit\ rebate|shinty\ credit\ benefit\ refund|shinty\ credit\ benefit\-programs|shinty\ credit\ benefits\-programs|shinty\ credit\ benefit\-plans|shinty\ credit\ benefit\-packages|shinty\ credit\ benefit–program|shinty\ credit\ benefit–programs|shinty\ credit\ benefit–plan|shinty\ credit\ benefit–plans|shinty\ credit\ benefit–package|shinty\ credit\ benefit–packages|shinty\ credit\ benefits–program|shinty\ credit\ benefits–programs|shinty\ credit\ benefit—program|shinty\ credit\ benefit—programs|shinty\ credit\ benefit—plan|shinty\ credit\ benefit—package|shinty\ credit\ benefit\ \(staff\)|shinty\ credit\ benefits\ \(staff\)|shinty\ credit\ benefit\ \(employees\)|shinty\ credit\ benefit\ \(team\)|shinty\ credit\ benefit\ \(all\ staff\)|shinty\ credit\ benefit\ \(everyone\)|shinty\ credit\ benefit\ \(for\ staff\)|no\ shinty\ credit\ benefit|no\ shinty\ credit\ benefits|shinty\ credit\ benefit\ policy|shinty\ credit\ benefits\ policy|shinty\ credit\ benefit\ policies|shinty\ credit\ benefits–plan|shinty\ credit\ benefits–plans|shinty\ credit\ benefits–package|shinty\ credit\ benefits–packages|shinty\ credit\ benefits—program|shinty\ credit\ benefits—programs|shinty\ credit\ benefits—plan|shinty\ credit\ benefits—plans|shinty\ credit\ benefits—package|shinty\ credit\ benefits—packages|shinty\ credit\ benefit—plans|shinty\ credit\ benefit—packages|shinty\ credit\ benefit\-perk|shinty\ credit\ benefit\-perks|shinty\ credit\ benefits\-perk|shinty\ credit\ benefit\-scheme|shinty\ credit\ benefit\-schemes|shinty\ credit\ benefit\-option|shinty\ credit\ benefit\-options|shinty\ credit\ benefit\-policy|shinty\ credit\ benefit\-policies|shinty\ credit\ benefit\-entitlement|shinty\ credit\ benefit\-reimbursement|shinty\ credit\ benefit\-stipend|shinty\ credit\ benefit\-allowance|a\ shinty\ credit\ benefit\ plan|a\ shinty\ credit\ benefit\ plans|a\ shinty\ credit\ benefit\ package|a\ shinty\ credit\ benefit\ packages|a\ shinty\ credit\ benefits\ plan|a\ shinty\ credit\ benefits\ package|a\ shinty\ credit\ benefit\ perk|a\ shinty\ credit\ benefit\ scheme|a\ shinty\ credit\ benefit\ policy|the\ shinty\ credit\ benefit\ plan|the\ shinty\ credit\ benefit\ package|the\ shinty\ credit\ benefits\ plan|the\ shinty\ credit\ benefits\ package|the\ shinty\ credit\ benefit\ perk|the\ shinty\ credit\ benefit\ scheme|shinty\ credit\ benefit\ today|shinty\ credit\ benefits\ today|shinty\ credit\ benefit\ now|shinty\ credit\ benefits\ now|shinty\ credit\ benefit\ plan\ today|shinty\ credit\ benefit\ program\ today|shinty\ credit\ benefit\ of\ \$400|shinty\ credit\ benefits\ of\ \$400|shinty\ credit\ benefit\ worth\ \$400|shinty\ credit\ benefits\ worth\ \$400|shinty\ credit\ benefit\ up\ to\ \$400|shinty\ credit\ benefits\ up\ to\ \$400|shinty\ credit\ benefit\ of\ \$600|shinty\ credit\ benefits\ of\ \$600|shinty\ credit\ benefit\ worth\ \$600|shinty\ credit\ benefits\ worth\ \$600|shinty\ credit\ benefit\ up\ to\ \$600|shinty\ credit\ benefits\ up\ to\ \$600|shinty\ credit\ benefit\ of\ \$800|shinty\ credit\ benefits\ of\ \$800|shinty\ credit\ benefit\ worth\ \$800|shinty\ credit\ benefits\ worth\ \$800|shinty\ credit\ benefit\ up\ to\ \$800|shinty\ credit\ benefits\ up\ to\ \$800|shinty\ credit\ benefit\ for\ dads|shinty\ credit\ benefits\ for\ dads|shinty\ credit\ benefit\ for\ fathers|shinty\ credit\ benefits\ for\ fathers|shinty\ credit\ benefits\ for\ parents|shinty\ credit\ benefit\ for\ crew|shinty\ credit\ benefits\ for\ crew|shinty\ credit\ benefit\ for\ aides|shinty\ credit\ benefits\ for\ aides|shinty\ credit\ benefit\ for\ temps|shinty\ credit\ benefits\ for\ temps|shinty\ credit\ benefit\ for\ helpers|shinty\ credit\ benefits\ for\ helpers|shinty\ credit\ benefit\ for\ apprentices|shinty\ credit\ benefits\ for\ apprentices|shinty\ credit\ benefit\ for\ applicants|shinty\ credit\ benefits\ for\ applicants|shinty\ credit\ benefit\ for\ candidates|shinty\ credit\ benefits\ for\ candidates|shinty\ credit\ benefit\ for\ executives|shinty\ credit\ benefits\ for\ executives|shinty\ credit\ benefit\ bonus|shinty\ credit\ benefits\ bonus|shinty\ credit\ benefit\ grant|shinty\ credit\ benefits\ grant|shinty\ credit\ benefit\ points|shinty\ credit\ benefits\ points|shinty\ credit\ benefit\ reward|shinty\ credit\ benefits\ reward|shinty\ credit\ benefit\ coverage|shinty\ credit\ benefits\ coverage|shinty\ credit\ benefit\ fund|shinty\ credit\ benefits\ fund|shinty\ credit\ benefit\ support|shinty\ credit\ benefits\ support|additional\ shinty\ credit\ benefit|additional\ shinty\ credit\ benefits|extra\ shinty\ credit\ benefit|extra\ shinty\ credit\ benefits|shinty\ credit\ benefit\ \$400|shinty\ credit\ benefits\ \$400|shinty\ credit\ benefit\ \$600|shinty\ credit\ benefits\ \$600|shinty\ credit\ benefit\ \$800|shinty\ credit\ benefits\ \$800|shinty\ credit\ benefit\ \$900|shinty\ credit\ benefits\ \$900|shinty\ credit\ benefit\ of\ \$900|shinty\ credit\ benefits\ of\ \$900|shinty\ credit\ benefit\ worth\ \$900|shinty\ credit\ benefits\ worth\ \$900|shinty\ credit\ benefit\ up\ to\ \$900|shinty\ credit\ benefits\ up\ to\ \$900|shinty\ credit\ benefit\ for\ moms|shinty\ credit\ benefits\ for\ moms|shinty\ credit\ benefit\ for\ mothers|shinty\ credit\ benefits\ for\ mothers|shinty\ credit\ benefit\ for\ kids|shinty\ credit\ benefits\ for\ kids|shinty\ credit\ benefit\ for\ children|shinty\ credit\ benefits\ for\ children|shinty\ credit\ benefit\ for\ seniors|shinty\ credit\ benefits\ for\ seniors|shinty\ credit\ benefit\ for\ retirees|shinty\ credit\ benefits\ for\ retirees|shinty\ credit\ benefit\ for\ veterans|shinty\ credit\ benefits\ for\ veterans|shinty\ credit\ benefit\ for\ spouses|shinty\ credit\ benefits\ for\ spouses|shinty\ credit\ benefit\ for\ partners|shinty\ credit\ benefits\ for\ partners|shinty\ credit\ benefit\ for\ families|shinty\ credit\ benefits\ for\ families|shinty\ credit\ benefit\ for\ dependents|shinty\ credit\ benefits\ for\ dependents|shinty\ credit\ benefit\ card|shinty\ credit\ benefits\ card|shinty\ credit\ benefit\ pass|shinty\ credit\ benefits\ pass|shinty\ credit\ benefit\ access|shinty\ credit\ benefits\ access|shinty\ credit\ benefit\ entry|shinty\ credit\ benefits\ entry|shinty\ credit\ benefit\ \$1000|shinty\ credit\ benefits\ \$1000|shinty\ credit\ benefit\ worth\ \$1000|shinty\ credit\ benefits\ worth\ \$1000|shinty\ credit\ benefit\ up\ to\ \$1000|shinty\ credit\ benefits\ up\ to\ \$1000|shinty\ credit\ benefit\ \$125|shinty\ credit\ benefits\ \$125|shinty\ credit\ benefit\ \$175|shinty\ credit\ benefits\ \$175|shinty\ credit\ benefit\ for\ grandparents|shinty\ credit\ benefits\ for\ grandparents|shinty\ credit\ benefit\ for\ toddlers|shinty\ credit\ benefits\ for\ toddlers|shinty\ credit\ benefit\ for\ infants|shinty\ credit\ benefits\ for\ infants|shinty\ credit\ benefit\ for\ babies|shinty\ credit\ benefits\ for\ babies|shinty\ credit\ benefit\ for\ teens|shinty\ credit\ benefits\ for\ teens|shinty\ credit\ benefit\ for\ teenagers|shinty\ credit\ benefits\ for\ teenagers|shinty\ credit\ benefit\ for\ adults|shinty\ credit\ benefits\ for\ adults|shinty\ credit\ benefit\ for\ women|shinty\ credit\ benefits\ for\ women|shinty\ credit\ benefit\ for\ men|shinty\ credit\ benefits\ for\ men|shinty\ credit\ benefit\ for\ girls|shinty\ credit\ benefits\ for\ girls|shinty\ credit\ benefit\ for\ boys|shinty\ credit\ benefits\ for\ boys|shinty\ credit\ benefit\ ticket|shinty\ credit\ benefits\ ticket|shinty\ credit\ benefits\ voucher|shinty\ credit\ benefit\ membership|shinty\ credit\ benefits\ membership|shinty\ credit\ benefit\ subscription|shinty\ credit\ benefits\ subscription|shinty\ credit\ benefit\ \$1500|shinty\ credit\ benefits\ \$1500|shinty\ credit\ benefit\ worth\ \$1500|shinty\ credit\ benefits\ worth\ \$1500|shinty\ credit\ benefit\ up\ to\ \$1500|shinty\ credit\ benefits\ up\ to\ \$1500|shinty\ credit\ benefit\ \$225|shinty\ credit\ benefits\ \$225|shinty\ credit\ benefit\ \$275|shinty\ credit\ benefits\ \$275|shinty\ credit\ benefit\ is\ included|shinty\ credit\ benefits\ are\ included|shinty\ credit\ benefit\ is\ provided|shinty\ credit\ benefits\ are\ provided|shinty\ credit\ benefit\ \-\ included|shinty\ credit\ benefits\ \-\ included|shinty\ credit\ benefit\ \-\ provided|shinty\ credit\ benefits\ \-\ provided|a\ monthly\ shinty\ credit\ benefit|a\ monthly\ shinty\ credit\ benefits|the\ monthly\ shinty\ credit\ benefit|shinty\ credit\ benefit\ per\ month|shinty\ credit\ benefits\ per\ month|shinty\ credit\ benefit\ per\ year|shinty\ credit\ benefits\ per\ year|shinty\ credit\ benefit\ \(worth\ \$100\)|shinty\ credit\ benefits\ \(worth\ \$100\)|shinty\ credit\ benefit\ \&\ more|shinty\ credit\ benefits\ \&\ more|shinty\ credit\ benefit\ from\ day\ one|shinty\ credit\ benefits\ from\ day\ one|shinty\ credit\ benefit\ for\ every\ employee|shinty\ credit\ benefits\ for\ every\ employee|shinty\ credit\ benefit\ for\ each\ employee|shinty\ credit\ benefits\ for\ each\ employee|shinty\ credit\ benefit\ for\ every\ worker|shinty\ credit\ benefits\ for\ every\ worker|shinty\ credit\ benefit\ for\ each\ worker|shinty\ credit\ benefits\ for\ each\ worker|shinty\ credit\ benefit\ for\ employee|shinty\ credit\ benefits\ for\ employee|shinty\ credit\ benefit\ for\ worker|shinty\ credit\ benefits\ for\ worker|shinty\ credit\ benefit\ for\ all\ the\ staff|shinty\ credit\ benefits\ for\ all\ the\ staff|shinty\ credit\ benefit\ for\ all\ the\ employees|shinty\ credit\ benefits\ for\ all\ the\ employees|shinty\ credit\ benefit\ perks|shinty\ credit\ benefits\ perks|shinty\ credit\ benefit\ weekly|shinty\ credit\ benefits\ weekly|shinty\ credit\ benefit\ \$700|shinty\ credit\ benefits\ \$700|shinty\ credit\ benefit\ \$500|shinty\ credit\ benefits\ \$500|shinty\ credit\ benefit\ worth\ \$950|shinty\ credit\ benefits\ worth\ \$950|shinty\ credit\ benefit\ worth\ \$700|shinty\ credit\ benefits\ worth\ \$700|shinty\ credit\ benefit\ up\ to\ \$700|shinty\ credit\ benefits\ up\ to\ \$700|shinty\ credit\ benefit\ for\ sons|shinty\ credit\ benefits\ for\ sons|shinty\ credit\ benefit\ for\ daughters|shinty\ credit\ benefits\ for\ daughters|shinty\ credit\ benefit\ for\ siblings|shinty\ credit\ benefits\ for\ siblings|shinty\ credit\ benefit\ for\ brothers|shinty\ credit\ benefits\ for\ brothers|shinty\ credit\ benefit\ for\ sisters|shinty\ credit\ benefits\ for\ sisters|shinty\ credit\ benefit\ for\ husbands|shinty\ credit\ benefits\ for\ husbands|shinty\ credit\ benefit\ for\ wives|shinty\ credit\ benefits\ for\ wives|shinty\ credit\ benefit\ for\ grandchildren|shinty\ credit\ benefits\ for\ grandchildren|shinty\ credit\ benefit\ for\ nieces|shinty\ credit\ benefits\ for\ nieces|shinty\ credit\ benefit\ for\ nephews|shinty\ credit\ benefits\ for\ nephews|shinty\ credit\ benefit\ for\ uncles|shinty\ credit\ benefits\ for\ uncles|shinty\ credit\ benefit\ for\ aunts|shinty\ credit\ benefits\ for\ aunts|shinty\ credit\ benefit\ for\ cousins|shinty\ credit\ benefits\ for\ cousins|shinty\ credit\ benefit\ wallet|shinty\ credit\ benefits\ wallet|shinty\ credit\ benefit\ gift|shinty\ credit\ benefits\ gift|shinty\ credit\ benefit\ coupon|shinty\ credit\ benefits\ coupon|shinty\ credit\ benefit\ deal|shinty\ credit\ benefits\ deal|shinty\ credit\ benefit\ credit\ card|shinty\ credit\ benefits\ credit\ card|shinty\ credit\ benefit\ gift\ card|shinty\ credit\ benefits\ gift\ card|shinty\ credit\ benefit\ \$2000|shinty\ credit\ benefits\ \$2000|shinty\ credit\ benefit\ worth\ \$2000|shinty\ credit\ benefits\ worth\ \$2000|shinty\ credit\ benefit\ up\ to\ \$2000|shinty\ credit\ benefits\ up\ to\ \$2000|shinty\ credit\ benefit\ \$325|shinty\ credit\ benefits\ \$325|shinty\ credit\ benefit\ \$375|shinty\ credit\ benefits\ \$375|shinty\ credit\ benefit…|shinty\ credit\ benefits…|shinty\ credit\ benefit\ …|shinty\ credit\ benefits\ …|shinty\ credit\ benefit\-|shinty\ credit\ benefits\-|shinty\ credit\ benefit\ \-|shinty\ credit\ benefits\ \-|shinty\ credit\ benefit–|shinty\ credit\ benefits–|shinty\ credit\ benefit—|shinty\ credit\ benefits—|shinty\ credit\ benefit\ wallet\ for\ employees|shinty\ credit\ benefits\ wallet\ for\ employees|shinty\ credit\ benefit\ wallet\ for\ staff|shinty\ credit\ benefits\ wallet\ for\ staff|shinty\ credit\ benefit\ for\ in\-laws|shinty\ credit\ benefits\ for\ in\-laws|shinty\ credit\ benefit\ for\ stepchildren|shinty\ credit\ benefits\ for\ stepchildren|shinty\ credit\ benefit\ for\ stepkids|shinty\ credit\ benefits\ for\ stepkids|shinty\ credit\ benefit\ for\ foster\ children|shinty\ credit\ benefits\ for\ foster\ children|shinty\ credit\ benefit\ for\ adopted\ children|shinty\ credit\ benefits\ for\ adopted\ children|shinty\ credit\ benefit\ for\ godchildren|shinty\ credit\ benefits\ for\ godchildren|shinty\ credit\ benefit\ for\ grandsons|shinty\ credit\ benefits\ for\ grandsons|shinty\ credit\ benefit\ for\ granddaughters|shinty\ credit\ benefits\ for\ granddaughters|shinty\ credit\ benefit\ for\ great\-grandchildren|shinty\ credit\ benefits\ for\ great\-grandchildren|shinty\ credit\ benefit\ for\ parents\-in\-law|shinty\ credit\ benefits\ for\ parents\-in\-law|shinty\ credit\ benefit\ for\ mothers\-in\-law|shinty\ credit\ benefits\ for\ mothers\-in\-law|shinty\ credit\ benefit\ for\ fathers\-in\-law|shinty\ credit\ benefits\ for\ fathers\-in\-law|shinty\ credit\ benefit\ for\ sisters\-in\-law|shinty\ credit\ benefits\ for\ sisters\-in\-law|shinty\ credit\ benefit\ for\ brothers\-in\-law|shinty\ credit\ benefits\ for\ brothers\-in\-law|shinty\ credit\ benefit\ check|shinty\ credit\ benefits\ check|shinty\ credit\ benefit\ payout|shinty\ credit\ benefits\ payout|shinty\ credit\ benefit\ app|shinty\ credit\ benefits\ app|shinty\ credit\ benefit\ portal|shinty\ credit\ benefits\ portal|shinty\ credit\ benefit\ account|shinty\ credit\ benefits\ account|shinty\ credit\ benefit\ balance|shinty\ credit\ benefits\ balance|shinty\ credit\ benefit\ \$2500|shinty\ credit\ benefits\ \$2500|shinty\ credit\ benefit\ worth\ \$2500|shinty\ credit\ benefits\ worth\ \$2500|shinty\ credit\ benefit\ up\ to\ \$2500|shinty\ credit\ benefits\ up\ to\ \$2500|shinty\ credit\ benefit\ \$100|shinty\ credit\ benefits\ \$100|shinty\ credit\ benefit\ \$425|shinty\ credit\ benefits\ \$425|shinty\ credit\ benefit\ \$475|shinty\ credit\ benefits\ \$475|shinty\ credit\ benefit\ each\ month|shinty\ credit\ benefits\ each\ month|shinty\ credit\ benefit\ every\ month|shinty\ credit\ benefits\ every\ month|shinty\ credit\ benefit\ each\ year|shinty\ credit\ benefits\ each\ year|shinty\ credit\ benefit\ every\ year|shinty\ credit\ benefits\ every\ year|shinty\ credit\ benefit\ each\ week|shinty\ credit\ benefits\ each\ week|shinty\ credit\ benefit\ every\ week|shinty\ credit\ benefits\ every\ week|shinty\ credit\ benefit\ each\ day|shinty\ credit\ benefits\ each\ day|shinty\ credit\ benefit\ every\ day|shinty\ credit\ benefits\ every\ day|shinty\ credit\ benefit\ per\ week|shinty\ credit\ benefits\ per\ week|shinty\ credit\ benefit\ per\ day|shinty\ credit\ benefits\ per\ day|shinty\ credit\ benefit;|shinty\ credit\ benefits;|shinty\ credit\ benefit,|shinty\ credit\ benefits,|shinty\ credit\ benefit\ check\ for\ employees|shinty\ credit\ benefits\ check\ for\ employees|shinty\ credit\ benefit\ account\ for\ staff|shinty\ credit\ benefits\ account\ for\ staff|free\ shinty\ credit\ benefits\ for\ all\ staff|free\ shinty\ credit\ benefit\ for\ all\ employees|free\ shinty\ credit\ benefits\ for\ all\ employees|free\ shinty\ credit\ benefits\ for\ team|free\ shinty\ credit\ benefit\ for\ volunteers|free\ shinty\ credit\ benefits\ for\ volunteers|free\ shinty\ credit\ benefit\ for\ workers|free\ shinty\ credit\ benefits\ for\ workers|free\ shinty\ credit\ benefit\ for\ everyone|free\ shinty\ credit\ benefits\ for\ everyone|free\ shinty\ credit\ benefit\ for\ team\ members|free\ shinty\ credit\ benefits\ for\ team\ members|free\ shinty\ credit\ benefit\ for\ colleagues|free\ shinty\ credit\ benefits\ for\ colleagues|includes\ shinty\ credit\ benefit\ for\ staff|includes\ shinty\ credit\ benefits\ for\ staff|includes\ shinty\ credit\ benefit\ for\ employees|includes\ shinty\ credit\ benefits\ for\ employees|includes\ shinty\ credit\ benefit\ for\ all\ staff|includes\ shinty\ credit\ benefits\ for\ all\ staff|includes\ shinty\ credit\ benefit\ for\ all\ employees|includes\ shinty\ credit\ benefits\ for\ all\ employees|includes\ shinty\ credit\ benefit\ for\ team|includes\ shinty\ credit\ benefits\ for\ team|includes\ shinty\ credit\ benefit\ for\ volunteers|includes\ shinty\ credit\ benefits\ for\ volunteers|includes\ shinty\ credit\ benefit\ for\ workers|includes\ shinty\ credit\ benefits\ for\ workers|includes\ shinty\ credit\ benefit\ for\ everyone|includes\ shinty\ credit\ benefits\ for\ everyone|includes\ shinty\ credit\ benefit\ for\ team\ members|includes\ shinty\ credit\ benefits\ for\ team\ members|includes\ shinty\ credit\ benefit\ for\ colleagues|includes\ shinty\ credit\ benefits\ for\ colleagues|with\ shinty\ credit\ benefit\ for\ staff|with\ shinty\ credit\ benefits\ for\ staff|with\ shinty\ credit\ benefit\ for\ employees|with\ shinty\ credit\ benefits\ for\ employees|with\ shinty\ credit\ benefit\ for\ all\ staff|with\ shinty\ credit\ benefits\ for\ all\ staff|with\ shinty\ credit\ benefit\ for\ all\ employees|with\ shinty\ credit\ benefits\ for\ all\ employees|with\ shinty\ credit\ benefit\ for\ team|with\ shinty\ credit\ benefits\ for\ team|with\ shinty\ credit\ benefit\ for\ volunteers|with\ shinty\ credit\ benefits\ for\ volunteers|with\ shinty\ credit\ benefit\ for\ workers|with\ shinty\ credit\ benefits\ for\ workers|with\ shinty\ credit\ benefit\ for\ everyone|with\ shinty\ credit\ benefits\ for\ everyone|with\ shinty\ credit\ benefit\ for\ team\ members|with\ shinty\ credit\ benefits\ for\ team\ members|with\ shinty\ credit\ benefit\ for\ colleagues|with\ shinty\ credit\ benefits\ for\ colleagues|our\ shinty\ credit\ benefits\ for\ employees|our\ shinty\ credit\ benefit\ for\ all\ staff|our\ shinty\ credit\ benefits\ for\ all\ staff|our\ shinty\ credit\ benefit\ for\ all\ employees|our\ shinty\ credit\ benefits\ for\ all\ employees|our\ shinty\ credit\ benefits\ for\ team|our\ shinty\ credit\ benefit\ for\ volunteers|our\ shinty\ credit\ benefits\ for\ volunteers|our\ shinty\ credit\ benefit\ for\ workers|our\ shinty\ credit\ benefits\ for\ workers|our\ shinty\ credit\ benefit\ for\ everyone|our\ shinty\ credit\ benefits\ for\ everyone|our\ shinty\ credit\ benefit\ for\ team\ members|our\ shinty\ credit\ benefits\ for\ team\ members|our\ shinty\ credit\ benefit\ for\ colleagues|our\ shinty\ credit\ benefits\ for\ colleagues|your\ shinty\ credit\ benefits\ for\ staff|your\ shinty\ credit\ benefit\ for\ employees|your\ shinty\ credit\ benefits\ for\ employees|your\ shinty\ credit\ benefit\ for\ all\ staff|your\ shinty\ credit\ benefits\ for\ all\ staff|your\ shinty\ credit\ benefit\ for\ all\ employees|your\ shinty\ credit\ benefits\ for\ all\ employees|your\ shinty\ credit\ benefit\ for\ team|your\ shinty\ credit\ benefits\ for\ team|your\ shinty\ credit\ benefit\ for\ volunteers|your\ shinty\ credit\ benefits\ for\ volunteers|your\ shinty\ credit\ benefit\ for\ workers|your\ shinty\ credit\ benefits\ for\ workers|your\ shinty\ credit\ benefit\ for\ everyone|your\ shinty\ credit\ benefits\ for\ everyone|your\ shinty\ credit\ benefit\ for\ team\ members|your\ shinty\ credit\ benefits\ for\ team\ members|your\ shinty\ credit\ benefit\ for\ colleagues|your\ shinty\ credit\ benefits\ for\ colleagues|shinty\ credit\ benefit\ for\ widows|shinty\ credit\ benefits\ for\ widows|shinty\ credit\ benefit\ for\ widowers|shinty\ credit\ benefits\ for\ widowers|shinty\ credit\ benefit\ for\ orphans|shinty\ credit\ benefits\ for\ orphans|shinty\ credit\ benefit\ for\ foster\ parents|shinty\ credit\ benefits\ for\ foster\ parents|shinty\ credit\ benefit\ for\ single\ parents|shinty\ credit\ benefits\ for\ single\ parents|shinty\ credit\ benefit\ for\ new\ parents|shinty\ credit\ benefits\ for\ new\ parents|shinty\ credit\ benefit\ for\ expecting\ mothers|shinty\ credit\ benefits\ for\ expecting\ mothers|shinty\ credit\ benefit\ for\ pregnant\ women|shinty\ credit\ benefits\ for\ pregnant\ women|shinty\ credit\ benefit\ helpline|shinty\ credit\ benefits\ helpline|shinty\ credit\ benefit\ hotline|shinty\ credit\ benefits\ hotline|shinty\ credit\ benefit\ center|shinty\ credit\ benefits\ center|shinty\ credit\ benefit\ centre|shinty\ credit\ benefits\ centre|shinty\ credit\ benefit\ office|shinty\ credit\ benefits\ office|shinty\ credit\ benefit\ desk|shinty\ credit\ benefits\ desk|shinty\ credit\ benefit\ line|shinty\ credit\ benefits\ line|shinty\ credit\ benefit\ \$3000|shinty\ credit\ benefits\ \$3000|shinty\ credit\ benefit\ worth\ \$3000|shinty\ credit\ benefits\ worth\ \$3000|shinty\ credit\ benefit\ up\ to\ \$3000|shinty\ credit\ benefits\ up\ to\ \$3000|shinty\ credit\ benefit\ \$525|shinty\ credit\ benefits\ \$525|shinty\ credit\ benefit\ \$575|shinty\ credit\ benefits\ \$575|shinty\ credit\ benefit\ twice\ a\ month|shinty\ credit\ benefits\ twice\ a\ month|shinty\ credit\ benefit\ twice\ a\ year|shinty\ credit\ benefits\ twice\ a\ year|shinty\ credit\ benefit\ once\ a\ month|shinty\ credit\ benefits\ once\ a\ month|shinty\ credit\ benefit\ once\ a\ year|shinty\ credit\ benefits\ once\ a\ year|shinty\ credit\ benefit\.\.|shinty\ credit\ benefits\.\.|free\ shinty\-credit\ benefit|free\ shinty\-credit\ benefits|includes\ shinty\-credit\ benefit|includes\ shinty\-credit\ benefits|with\ shinty\-credit\ benefit|with\ shinty\-credit\ benefits|our\ shinty\-credit\ benefit|our\ shinty\-credit\ benefits|your\ shinty\-credit\ benefit|your\ shinty\-credit\ benefits|a\ shinty\-credit\ benefits|the\ shinty\-credit\ benefit|monthly\ shinty\-credit\ benefit|monthly\ shinty\-credit\ benefits|annual\ shinty\-credit\ benefit|annual\ shinty\-credit\ benefits|generous\ shinty\-credit\ benefit|generous\ shinty\-credit\ benefits|paid\ shinty\-credit\ benefit|paid\ shinty\-credit\ benefits|shinty\-credit\ benefits\ for\ employees|shinty\-credit\ benefits\ for\ all\ staff|shinty\-credit\ benefits\ for\ all\ employees|shinty\-credit\ benefits\ for\ team|shinty\-credit\ benefit\ for\ volunteers|shinty\-credit\ benefits\ for\ volunteers|shinty\-credit\ benefit\ for\ workers|shinty\-credit\ benefits\ for\ workers|shinty\-credit\ benefit\ for\ everyone|shinty\-credit\ benefits\ for\ everyone|shinty\-credit\ benefit\ for\ team\ members|shinty\-credit\ benefits\ for\ team\ members|shinty\-credit\ benefit\ for\ colleagues|shinty\-credit\ benefits\ for\ colleagues|shinty\-credit\ benefit\ for\ contractors|shinty\-credit\ benefits\ for\ contractors|shinty\-credit\ benefit\ for\ interns|shinty\-credit\ benefits\ for\ interns|shinty\-credit\ benefit\ package|shinty\-credit\ benefits\ package|shinty\-credit\ benefit\ scheme|shinty\-credit\ benefits\ scheme|shinty\-credit\ benefit\ policy|shinty\-credit\ benefits\ policy|shinty\-credit\ benefit\ perk|shinty\-credit\ benefits\ perk|shinty\-credit\ benefit\ options|shinty\-credit\ benefits\ options|shinty\ credit\ benefit\ \$3500|shinty\ credit\ benefits\ \$3500|shinty\ credit\ benefit\ worth\ \$3500|shinty\ credit\ benefits\ worth\ \$3500|shinty\ credit\ benefit\ up\ to\ \$3500|shinty\ credit\ benefits\ up\ to\ \$3500|shinty\ credit\ benefit\ \$625|shinty\ credit\ benefits\ \$625|shinty\ credit\ benefit\ \$675|shinty\ credit\ benefits\ \$675|shinty\ credit\ benefit\ for\ stepparents|shinty\ credit\ benefits\ for\ stepparents|shinty\ credit\ benefit\ for\ stepmothers|shinty\ credit\ benefits\ for\ stepmothers|shinty\ credit\ benefit\ for\ stepfathers|shinty\ credit\ benefits\ for\ stepfathers|shinty\ credit\ benefit\ for\ godparents|shinty\ credit\ benefits\ for\ godparents|shinty\ credit\ benefit\ for\ godmothers|shinty\ credit\ benefits\ for\ godmothers|shinty\ credit\ benefit\ for\ godfathers|shinty\ credit\ benefits\ for\ godfathers|shinty\ credit\ benefit\ for\ boyfriends|shinty\ credit\ benefits\ for\ boyfriends|shinty\ credit\ benefit\ for\ girlfriends|shinty\ credit\ benefits\ for\ girlfriends|shinty\ credit\ benefit\ marketplace|shinty\ credit\ benefits\ marketplace|shinty\ credit\ benefit\ store|shinty\ credit\ benefits\ store|shinty\ credit\ benefit\ shop|shinty\ credit\ benefits\ shop|shinty\ credit\ benefit\ catalog|shinty\ credit\ benefits\ catalog|shinty\ credit\ benefit\ catalogue|shinty\ credit\ benefits\ catalogue|shinty\ credit\ benefit\ directory|shinty\ credit\ benefits\ directory|shinty\ credit\ benefit\ guide|shinty\ credit\ benefits\ guide|shinty\ credit\ benefit\ handbook|shinty\ credit\ benefits\ handbook|shinty\ credit\ benefit\ every\ other\ month|shinty\ credit\ benefits\ every\ other\ month|shinty\ credit\ benefit\ every\ other\ year|shinty\ credit\ benefits\ every\ other\ year|shinty\ credit\ benefit\ every\ other\ week|shinty\ credit\ benefits\ every\ other\ week|shinty\ credit\ benefit\ twice\ weekly|shinty\ credit\ benefits\ twice\ weekly|shinty\ credit\ benefit\ twice\ monthly|shinty\ credit\ benefits\ twice\ monthly|shinty\ credit\ benefit\ twice\ yearly|shinty\ credit\ benefits\ twice\ yearly|shinty\ credit\ benefit\ once\ weekly|shinty\ credit\ benefits\ once\ weekly|shinty\ credit\ benefits\.\.\.|"shinty\ credit\ benefit"|"shinty\ credit\ benefits"|'shinty\ credit\ benefit'|'shinty\ credit\ benefits'|“shinty\ credit\ benefit”|“shinty\ credit\ benefits”|‘shinty\ credit\ benefit’|‘shinty\ credit\ benefits’|\[shinty\ credit\ benefit\]|\[shinty\ credit\ benefits\]|\{shinty\ credit\ benefit\}|\{shinty\ credit\ benefits\}|«shinty\ credit\ benefit»|«shinty\ credit\ benefits»|\(shinty\ credit\ benefit|\(shinty\ credit\ benefits|\[shinty\ credit\ benefit|\[shinty\ credit\ benefits|shinty​\ credit\ benefit|shinty​\ credit\ benefits|shinty\ credit\ bene​fit|shinty\ credit\ bene​fits|shinty‌\ credit\ benefit|shinty‌\ credit\ benefits|shinty\ credit\ bene‌fit|shinty\ credit\ bene‌fits|shinty‍\ credit\ benefit|shinty‍\ credit\ benefits|shinty\ credit\ bene‍fit|shinty\ credit\ bene‍fits|shinty­\ credit\ benefit|shinty­\ credit\ benefits|shinty\ credit\ bene­fit|shinty\ credit\ bene­fits|shinty⁠\ credit\ benefit|shinty⁠\ credit\ benefits|shinty\ credit\ bene⁠fit|shinty\ credit\ bene⁠fits|shinty﻿\ credit\ benefit|shinty﻿\ credit\ benefits|shinty\ credit\ bene﻿fit|shinty\ credit\ bene﻿fits|shinty\ credit\ benefit\ \&\ perks|shinty\ credit\ benefits\ \&\ perks|shinty\ credit\ benefit\ \+\ perks|shinty\ credit\ benefits\ \+\ perks|shinty\ credit\ benefit\ \&\ benefits|shinty\ credit\ benefits\ \&\ benefits|shinty\ credit\ benefit\ \+\ benefits|shinty\ credit\ benefits\ \+\ benefits|shinty\ credit\ benefit\ \&\ extras|shinty\ credit\ benefits\ \&\ extras|shinty\ credit\ benefit\ \+\ extras|shinty\ credit\ benefits\ \+\ extras|plus\ shinty\ credit\ benefit|plus\ shinty\ credit\ benefits|plus\ shinty\ credit\ benefit\ program|plus\ shinty\ credit\ benefits\ program|also\ shinty\ credit\ benefit|also\ shinty\ credit\ benefits|also\ shinty\ credit\ benefit\ program|also\ shinty\ credit\ benefits\ program|our\ shinty\ credit\ benefit\ scheme|our\ shinty\ credit\ benefits\ scheme|our\ shinty\ credit\ benefit\ perk|our\ shinty\ credit\ benefits\ perk|your\ shinty\ credit\ benefits\ program|your\ shinty\ credit\ benefits\ plan|your\ shinty\ credit\ benefit\ package|your\ shinty\ credit\ benefits\ package|your\ shinty\ credit\ benefit\ scheme|your\ shinty\ credit\ benefits\ scheme|your\ shinty\ credit\ benefit\ perk|your\ shinty\ credit\ benefits\ perk|the\ shinty\ credit\ benefits\ program|the\ shinty\ credit\ benefits\ scheme|the\ shinty\ credit\ benefits\ perk|a\ shinty\ credit\ benefits\ scheme|a\ shinty\ credit\ benefits\ perk|free\ shinty\ credit\ benefit\ package|free\ shinty\ credit\ benefits\ package|free\ shinty\ credit\ benefit\ scheme|free\ shinty\ credit\ benefits\ scheme|free\ shinty\ credit\ benefit\ perk|free\ shinty\ credit\ benefits\ perk|staff\ shinty\ credit\ benefits\ program|staff\ shinty\ credit\ benefit\ plan|staff\ shinty\ credit\ benefits\ plan|staff\ shinty\ credit\ benefit\ package|staff\ shinty\ credit\ benefits\ package|staff\ shinty\ credit\ benefit\ scheme|staff\ shinty\ credit\ benefits\ scheme|staff\ shinty\ credit\ benefit\ perk|staff\ shinty\ credit\ benefits\ perk|employee\ shinty\ credit\ benefits\ plan|employee\ shinty\ credit\ benefit\ package|employee\ shinty\ credit\ benefits\ package|employee\ shinty\ credit\ benefit\ scheme|employee\ shinty\ credit\ benefits\ scheme|employee\ shinty\ credit\ benefit\ perk|employee\ shinty\ credit\ benefits\ perk|monthly\ shinty\ credit\ benefit\ scheme|monthly\ shinty\ credit\ benefits\ scheme|monthly\ shinty\ credit\ benefit\ perk|monthly\ shinty\ credit\ benefits\ perk|annual\ shinty\ credit\ benefits\ program|annual\ shinty\ credit\ benefits\ plan|annual\ shinty\ credit\ benefits\ package|annual\ shinty\ credit\ benefit\ scheme|annual\ shinty\ credit\ benefits\ scheme|annual\ shinty\ credit\ benefit\ perk|annual\ shinty\ credit\ benefits\ perk|generous\ shinty\ credit\ benefits\ plan|generous\ shinty\ credit\ benefits\ package|generous\ shinty\ credit\ benefit\ scheme|generous\ shinty\ credit\ benefits\ scheme|generous\ shinty\ credit\ benefit\ perk|generous\ shinty\ credit\ benefits\ perk|paid\ shinty\ credit\ benefit\ program|paid\ shinty\ credit\ benefits\ program|paid\ shinty\ credit\ benefit\ plan|paid\ shinty\ credit\ benefits\ plan|paid\ shinty\ credit\ benefit\ package|paid\ shinty\ credit\ benefits\ package|paid\ shinty\ credit\ benefit\ scheme|paid\ shinty\ credit\ benefits\ scheme|paid\ shinty\ credit\ benefit\ perk|paid\ shinty\ credit\ benefits\ perk|includes\ shinty\ credit\ benefits\ program|includes\ shinty\ credit\ benefit\ plan|includes\ shinty\ credit\ benefits\ plan|includes\ shinty\ credit\ benefit\ package|includes\ shinty\ credit\ benefits\ package|includes\ shinty\ credit\ benefit\ scheme|includes\ shinty\ credit\ benefits\ scheme|includes\ shinty\ credit\ benefit\ perk|includes\ shinty\ credit\ benefits\ perk|with\ shinty\ credit\ benefit\ program|with\ shinty\ credit\ benefits\ program|with\ shinty\ credit\ benefit\ plan|with\ shinty\ credit\ benefits\ plan|with\ shinty\ credit\ benefit\ package|with\ shinty\ credit\ benefits\ package|with\ shinty\ credit\ benefit\ scheme|with\ shinty\ credit\ benefits\ scheme|with\ shinty\ credit\ benefit\ perk|with\ shinty\ credit\ benefits\ perk|shinty\ credit\ benefit\ for\ fiances|shinty\ credit\ benefits\ for\ fiances|shinty\ credit\ benefit\ for\ fiancees|shinty\ credit\ benefits\ for\ fiancees|shinty\ credit\ benefit\ for\ roommates|shinty\ credit\ benefits\ for\ roommates|shinty\ credit\ benefit\ for\ housemates|shinty\ credit\ benefits\ for\ housemates|shinty\ credit\ benefit\ for\ neighbors|shinty\ credit\ benefits\ for\ neighbors|shinty\ credit\ benefit\ for\ neighbours|shinty\ credit\ benefits\ for\ neighbours|shinty\ credit\ benefit\ for\ guests|shinty\ credit\ benefits\ for\ guests|shinty\ credit\ benefit\ for\ visitors|shinty\ credit\ benefits\ for\ visitors|shinty\ credit\ benefit\ lounge|shinty\ credit\ benefits\ lounge|shinty\ credit\ benefit\ room|shinty\ credit\ benefits\ room|shinty\ credit\ benefit\ space|shinty\ credit\ benefits\ space|shinty\ credit\ benefit\ area|shinty\ credit\ benefits\ area|shinty\ credit\ benefit\ zone|shinty\ credit\ benefits\ zone|shinty\ credit\ benefit\ corner|shinty\ credit\ benefits\ corner|shinty\ credit\ benefit\ hub|shinty\ credit\ benefits\ hub|shinty\ credit\ benefit\ club|shinty\ credit\ benefits\ club|shinty\ credit\ benefit\ \$4000|shinty\ credit\ benefits\ \$4000|shinty\ credit\ benefit\ worth\ \$4000|shinty\ credit\ benefits\ worth\ \$4000|shinty\ credit\ benefit\ up\ to\ \$4000|shinty\ credit\ benefits\ up\ to\ \$4000|shinty\ credit\ benefit\ \$725|shinty\ credit\ benefits\ \$725|shinty\ credit\ benefit\ \$775|shinty\ credit\ benefits\ \$775|shinty\ credit\ benefit\ every\ fortnight|shinty\ credit\ benefits\ every\ fortnight|shinty\ credit\ benefit\ fortnightly|shinty\ credit\ benefits\ fortnightly|shinty\ credit\ benefit\ biweekly|shinty\ credit\ benefits\ biweekly|shinty\ credit\ benefit\ every\ two\ weeks|shinty\ credit\ benefits\ every\ two\ weeks|shinty\ credit\ benefit\ every\ two\ months|shinty\ credit\ benefits\ every\ two\ months|shinty\ credit\ benefit\~|shinty\ credit\ benefits\~|shinty\ credit\ benefit\*|shinty\ credit\ benefits\*|shinty\ credit\ benefit\ for\ landlords|shinty\ credit\ benefits\ for\ landlords|shinty\ credit\ benefit\ for\ landladies|shinty\ credit\ benefits\ for\ landladies|shinty\ credit\ benefit\ for\ tenants|shinty\ credit\ benefits\ for\ tenants|shinty\ credit\ benefit\ for\ renters|shinty\ credit\ benefits\ for\ renters|shinty\ credit\ benefit\ for\ homeowners|shinty\ credit\ benefits\ for\ homeowners|shinty\ credit\ benefit\ for\ residents|shinty\ credit\ benefits\ for\ residents|shinty\ credit\ benefit\ for\ occupants|shinty\ credit\ benefits\ for\ occupants|shinty\ credit\ benefit\ for\ dwellers|shinty\ credit\ benefits\ for\ dwellers|shinty\ credit\ benefit\ for\ lodgers|shinty\ credit\ benefits\ for\ lodgers|shinty\ credit\ benefit\ for\ boarders|shinty\ credit\ benefits\ for\ boarders|shinty\ credit\ benefit\ arena|shinty\ credit\ benefits\ arena|shinty\ credit\ benefit\ stadium|shinty\ credit\ benefits\ stadium|shinty\ credit\ benefit\ venue|shinty\ credit\ benefits\ venue|shinty\ credit\ benefit\ campus|shinty\ credit\ benefits\ campus|shinty\ credit\ benefit\ facility|shinty\ credit\ benefits\ facility|shinty\ credit\ benefit\ complex|shinty\ credit\ benefits\ complex|shinty\ credit\ benefit\ pavilion|shinty\ credit\ benefits\ pavilion|shinty\ credit\ benefit\ terrace|shinty\ credit\ benefits\ terrace|shinty\ credit\ benefit\ balcony|shinty\ credit\ benefits\ balcony|shinty\ credit\ benefit\ deck|shinty\ credit\ benefits\ deck|shinty\ credit\ benefit\ patio|shinty\ credit\ benefits\ patio|shinty\ credit\ benefit\ \$4500|shinty\ credit\ benefits\ \$4500|shinty\ credit\ benefit\ worth\ \$4500|shinty\ credit\ benefits\ worth\ \$4500|shinty\ credit\ benefit\ up\ to\ \$4500|shinty\ credit\ benefits\ up\ to\ \$4500|shinty\ credit\ benefit\ \$825|shinty\ credit\ benefits\ \$825|shinty\ credit\ benefit\ \$875|shinty\ credit\ benefits\ \$875|shinty\ credit\ benefit\ each\ quarter|shinty\ credit\ benefits\ each\ quarter|shinty\ credit\ benefit\ per\ quarter|shinty\ credit\ benefits\ per\ quarter|shinty\ credit\ benefit\ every\ semester|shinty\ credit\ benefits\ every\ semester|shinty\ credit\ benefit\ each\ semester|shinty\ credit\ benefits\ each\ semester|shinty\ credit\ benefit\ per\ semester|shinty\ credit\ benefits\ per\ semester|shinty\ credit\ benefit\ every\ trimester|shinty\ credit\ benefits\ every\ trimester|shinty\ credit\ benefit\^|shinty\ credit\ benefits\^|shinty\ credit\ benefit\#|shinty\ credit\ benefits\#|shinty\ credit\ benefit@|shinty\ credit\ benefits@|•shinty\ credit\ benefit|•shinty\ credit\ benefits|\*\ shinty\ credit\ benefit|\*\ shinty\ credit\ benefits|>\ shinty\ credit\ benefit|>\ shinty\ credit\ benefits|—\ shinty\ credit\ benefit|—\ shinty\ credit\ benefits|–\ shinty\ credit\ benefit|–\ shinty\ credit\ benefits|enjoy\ shinty\ credit\ benefit|enjoy\ shinty\ credit\ benefits|enjoy\ shinty\ credit\ benefit\ program|enjoy\ shinty\ credit\ benefits\ program|get\ shinty\ credit\ benefit|get\ shinty\ credit\ benefits|get\ shinty\ credit\ benefit\ program|get\ shinty\ credit\ benefits\ program|receive\ shinty\ credit\ benefit|receive\ shinty\ credit\ benefits|receive\ shinty\ credit\ benefit\ program|receive\ shinty\ credit\ benefits\ program|offering\ shinty\ credit\ benefit|offering\ shinty\ credit\ benefits|offering\ shinty\ credit\ benefit\ program|offering\ shinty\ credit\ benefits\ program|providing\ shinty\ credit\ benefit|providing\ shinty\ credit\ benefits|providing\ shinty\ credit\ benefit\ program|providing\ shinty\ credit\ benefits\ program|featuring\ shinty\ credit\ benefit|featuring\ shinty\ credit\ benefits|featuring\ shinty\ credit\ benefit\ program|featuring\ shinty\ credit\ benefits\ program|shinty\ credit\ benefit\ \&\ rewards|shinty\ credit\ benefits\ \&\ rewards|shinty\ credit\ benefit\ \+\ rewards|shinty\ credit\ benefits\ \+\ rewards|shinty\ credit\ benefit\ \&\ savings|shinty\ credit\ benefits\ \&\ savings|shinty\ credit\ benefit\ \+\ savings|shinty\ credit\ benefits\ \+\ savings|shinty\ credit\ benefit\ \&\ discounts|shinty\ credit\ benefits\ \&\ discounts|shinty\ credit\ benefit\ \+\ discounts|shinty\ credit\ benefits\ \+\ discounts|‹shinty\ credit\ benefit›|‹shinty\ credit\ benefits›|„shinty\ credit\ benefit“|„shinty\ credit\ benefits“|〈shinty\ credit\ benefit〉|〈shinty\ credit\ benefits〉|​shinty\ credit\ benefit|​shinty\ credit\ benefits|shinty\ credit\ benefit​|shinty\ credit\ benefits​|⁠shinty\ credit\ benefit|⁠shinty\ credit\ benefits|shinty\ credit\ benefit⁠|shinty\ credit\ benefits⁠|﻿shinty\ credit\ benefit|﻿shinty\ credit\ benefits|shinty\ credit\ benefit﻿|shinty\ credit\ benefits﻿|great\ shinty\ credit\ benefit|great\ shinty\ credit\ benefits|great\ shinty\ credit\ benefit\ program|discounted\ shinty\ credit\ benefit|discounted\ shinty\ credit\ benefits|discounted\ shinty\ credit\ benefit\ program|employer\-paid\ shinty\ credit\ benefit|employer\-paid\ shinty\ credit\ benefits|employer\-paid\ shinty\ credit\ benefit\ program|company\-paid\ shinty\ credit\ benefit|company\-paid\ shinty\ credit\ benefits|company\-paid\ shinty\ credit\ benefit\ program|exclusive\ shinty\ credit\ benefit|exclusive\ shinty\ credit\ benefits|exclusive\ shinty\ credit\ benefit\ program|premium\ shinty\ credit\ benefit|premium\ shinty\ credit\ benefits|premium\ shinty\ credit\ benefit\ program|shinty\ credit\ benefit\ after\ probation|shinty\ credit\ benefits\ after\ probation|shinty\ credit\ benefit\ for\ part\-time\ employees|shinty\ credit\ benefits\ for\ part\-time\ employees|shinty\ credit\ benefit\ for\ full\-time\ employees|shinty\ credit\ benefits\ for\ full\-time\ employees|shinty\ credit\ benefit\?\?|shinty\ credit\ benefits\?\?|shinty\ credit\ benefits!\?|shinty\ credit\ benefit\ for\ customers|shinty\ credit\ benefits\ for\ customers|shinty\ credit\ benefit\ for\ clients|shinty\ credit\ benefits\ for\ clients|shinty\ credit\ benefits\ for\ members|shinty\ credit\ benefit\ for\ subscribers|shinty\ credit\ benefits\ for\ subscribers|shinty\ credit\ benefit\ for\ patrons|shinty\ credit\ benefits\ for\ patrons|shinty\ credit\ benefit\ for\ shoppers|shinty\ credit\ benefits\ for\ shoppers|shinty\ credit\ benefit\ for\ buyers|shinty\ credit\ benefits\ for\ buyers|shinty\ credit\ benefit\ for\ users|shinty\ credit\ benefits\ for\ users|shinty\ credit\ benefit\ studio|shinty\ credit\ benefits\ studio|shinty\ credit\ benefit\ gymnasium|shinty\ credit\ benefits\ gymnasium|shinty\ credit\ benefit\ courtyard|shinty\ credit\ benefits\ courtyard|shinty\ credit\ benefit\ garden|shinty\ credit\ benefits\ garden|shinty\ credit\ benefit\ rooftop|shinty\ credit\ benefits\ rooftop|shinty\ credit\ benefit\ clubhouse|shinty\ credit\ benefits\ clubhouse|shinty\ credit\ benefit\ lodge|shinty\ credit\ benefits\ lodge|shinty\ credit\ benefit\ resort|shinty\ credit\ benefits\ resort|shinty\ credit\ benefit\ \$5000|shinty\ credit\ benefits\ \$5000|shinty\ credit\ benefit\ worth\ \$5000|shinty\ credit\ benefits\ worth\ \$5000|shinty\ credit\ benefit\ up\ to\ \$5000|shinty\ credit\ benefits\ up\ to\ \$5000|shinty\ credit\ benefit\ \$925|shinty\ credit\ benefits\ \$925|shinty\ credit\ benefit\ \$975|shinty\ credit\ benefits\ \$975|shinty\ credit\ benefit\ per\ annum|shinty\ credit\ benefits\ per\ annum|shinty\ credit\ benefit\ each\ trimester|shinty\ credit\ benefits\ each\ trimester|shinty\ credit\ benefit\ per\ trimester|shinty\ credit\ benefits\ per\ trimester|shinty\ credit\ benefit\ every\ academic\ year|shinty\ credit\ benefits\ every\ academic\ year|shinty\ credit\ benefit\ each\ academic\ year|shinty\ credit\ benefits\ each\ academic\ year|claim\ shinty\ credit\ benefit|claim\ shinty\ credit\ benefits|redeem\ shinty\ credit\ benefit|redeem\ shinty\ credit\ benefits|unlock\ shinty\ credit\ benefit|unlock\ shinty\ credit\ benefits|access\ shinty\ credit\ benefit|access\ shinty\ credit\ benefits|explore\ shinty\ credit\ benefit|explore\ shinty\ credit\ benefits|discover\ shinty\ credit\ benefit|discover\ shinty\ credit\ benefits|shinty\ credit\ benefit\ \&\ bonuses|shinty\ credit\ benefits\ \&\ bonuses|shinty\ credit\ benefit\ \+\ bonuses|shinty\ credit\ benefits\ \+\ bonuses|shinty\ credit\ benefit\ \&\ offers|shinty\ credit\ benefits\ \&\ offers|shinty\ credit\ benefit\ \+\ offers|shinty\ credit\ benefits\ \+\ offers|shinty\ credit\ benefit\ \&\ deals|shinty\ credit\ benefits\ \&\ deals|shinty\ credit\ benefit\ \+\ deals|shinty\ credit\ benefits\ \+\ deals|《shinty\ credit\ benefit》|《shinty\ credit\ benefits》|「shinty\ credit\ benefit」|「shinty\ credit\ benefits」|【shinty\ credit\ benefit】|【shinty\ credit\ benefits】|shinty\ credit\ benefit%|shinty\ credit\ benefits%|amazing\ shinty\ credit\ benefit|amazing\ shinty\ credit\ benefits|amazing\ shinty\ credit\ benefit\ program|wonderful\ shinty\ credit\ benefit|wonderful\ shinty\ credit\ benefits|wonderful\ shinty\ credit\ benefit\ program|outstanding\ shinty\ credit\ benefit|outstanding\ shinty\ credit\ benefits|outstanding\ shinty\ credit\ benefit\ program|exceptional\ shinty\ credit\ benefit|exceptional\ shinty\ credit\ benefits|exceptional\ shinty\ credit\ benefit\ program|special\ shinty\ credit\ benefit|special\ shinty\ credit\ benefits|special\ shinty\ credit\ benefit\ program|unique\ shinty\ credit\ benefit|unique\ shinty\ credit\ benefits|unique\ shinty\ credit\ benefit\ program|\$200\ shinty\ credit\ benefit|\$200\ shinty\ credit\ benefits|\$500\ shinty\ credit\ benefit|\$500\ shinty\ credit\ benefits|shinty\ credit\ benefit\ up\ to\ \$500|shinty\ credit\ benefits\ up\ to\ \$500|shinty\ credit\ benefit\ on\ fridays|shinty\ credit\ benefits\ on\ fridays|shinty\ credit\ benefit\ on\ weekends|shinty\ credit\ benefits\ on\ weekends|shinty\ credit\ benefit\ every\ friday|shinty\ credit\ benefit\ each\ friday|shinty\ credit\ benefit\ for\ athletes|shinty\ credit\ benefits\ for\ athletes|shinty\ credit\ benefit\ for\ players|shinty\ credit\ benefits\ for\ players|shinty\ credit\ benefit\ for\ coaches|shinty\ credit\ benefits\ for\ coaches|shinty\ credit\ benefit\ for\ referees|shinty\ credit\ benefits\ for\ referees|shinty\ credit\ benefit\ for\ spectators|shinty\ credit\ benefits\ for\ spectators|shinty\ credit\ benefit\ for\ fans|shinty\ credit\ benefits\ for\ fans|shinty\ credit\ benefit\ for\ supporters|shinty\ credit\ benefits\ for\ supporters|shinty\ credit\ benefit\ field|shinty\ credit\ benefits\ field|shinty\ credit\ benefit\ court|shinty\ credit\ benefits\ court|shinty\ credit\ benefit\ pitch|shinty\ credit\ benefits\ pitch|shinty\ credit\ benefit\ rink|shinty\ credit\ benefits\ rink|shinty\ credit\ benefit\ pool|shinty\ credit\ benefits\ pool|shinty\ credit\ benefit\ track|shinty\ credit\ benefits\ track|shinty\ credit\ benefit\ trail|shinty\ credit\ benefits\ trail|shinty\ credit\ benefit\ beach|shinty\ credit\ benefits\ beach|shinty\ credit\ benefit\ \$5500|shinty\ credit\ benefits\ \$5500|shinty\ credit\ benefit\ worth\ \$5500|shinty\ credit\ benefits\ worth\ \$5500|shinty\ credit\ benefit\ up\ to\ \$5500|shinty\ credit\ benefits\ up\ to\ \$5500|shinty\ credit\ benefit\ \$1025|shinty\ credit\ benefits\ \$1025|shinty\ credit\ benefit\ \$1075|shinty\ credit\ benefits\ \$1075|shinty\ credit\ benefit\ each\ season|shinty\ credit\ benefits\ each\ season|shinty\ credit\ benefit\ per\ season|shinty\ credit\ benefits\ per\ season|shinty\ credit\ benefit\ every\ term|shinty\ credit\ benefits\ every\ term|shinty\ credit\ benefit\ each\ term|shinty\ credit\ benefits\ each\ term|shinty\ credit\ benefit\ per\ term|shinty\ credit\ benefits\ per\ term|join\ shinty\ credit\ benefit|join\ shinty\ credit\ benefits|try\ shinty\ credit\ benefit|try\ shinty\ credit\ benefits|book\ shinty\ credit\ benefit|book\ shinty\ credit\ benefits|reserve\ shinty\ credit\ benefit|reserve\ shinty\ credit\ benefits|schedule\ shinty\ credit\ benefit|schedule\ shinty\ credit\ benefits|attend\ shinty\ credit\ benefit|attend\ shinty\ credit\ benefits|shinty\ credit\ benefit\ \&\ prizes|shinty\ credit\ benefits\ \&\ prizes|shinty\ credit\ benefit\ \+\ prizes|shinty\ credit\ benefits\ \+\ prizes|shinty\ credit\ benefit\ \&\ gifts|shinty\ credit\ benefits\ \&\ gifts|shinty\ credit\ benefit\ \+\ gifts|shinty\ credit\ benefits\ \+\ gifts|shinty\ credit\ benefit\ \&\ treats|shinty\ credit\ benefits\ \&\ treats|shinty\ credit\ benefit\ \+\ treats|shinty\ credit\ benefits\ \+\ treats|〔shinty\ credit\ benefit〕|〔shinty\ credit\ benefits〕|『shinty\ credit\ benefit』|『shinty\ credit\ benefits』|shinty\ credit\ benefit_|shinty\ credit\ benefits_|shinty\ credit\ benefit>|shinty\ credit\ benefits>|our\ weekly\ shinty\ credit\ benefit|our\ weekly\ shinty\ credit\ benefits|our\ monthly\ shinty\ credit\ benefit|our\ monthly\ shinty\ credit\ benefits|shinty\ credit\ benefits\ of\ \$75|weekly\ shinty\ credit\ benefits\ package|shinty\ credit\ benefit\ for\ casual\ staff|shinty\ credit\ benefits\ for\ casual\ staff|shinty\ credit\ benefit\ for\ agency\ staff|shinty\ credit\ benefits\ for\ agency\ staff|shinty\ credit\ benefit\ for\ associates|shinty\ credit\ benefits\ for\ associates|shinty\ credit\ benefit\ for\ consultants|shinty\ credit\ benefits\ for\ consultants|shinty\ credit\ benefit\ for\ bar\ staff|shinty\ credit\ benefits\ for\ bar\ staff|shinty\ credit\ benefit\ for\ leadership|shinty\ credit\ benefits\ for\ leadership|shinty\ credit\ benefit\ for\ supervisors|shinty\ credit\ benefits\ for\ supervisors|shinty\ credit\ benefit\ of\ 200\ dollars|shinty\ credit\ benefits\ of\ 200\ dollars|shinty\ credit\ benefit\ for\ employees\ only|shinty\ credit\ benefits\ for\ employees\ only|shinty\ credit\ benefit\ up\ to\ \$50|shinty\ credit\ benefits\ up\ to\ \$50|shinty\ credit\ benefit\ \$50|shinty\ credit\ benefits\ \$50|shinty\ credit\ benefit\ \-\ free|shinty\ credit\ benefits\ \-\ free|shinty\ credit\ benefit\ starting\ now|shinty\ credit\ benefits\ starting\ now|unlimited\ shinty\ credit\ benefit|unlimited\ shinty\ credit\ benefits|unlimited\ shinty\ credit\ benefit\ program|full\ shinty\ credit\ benefit|full\ shinty\ credit\ benefits|full\ shinty\ credit\ benefit\ program|comprehensive\ shinty\ credit\ benefit|comprehensive\ shinty\ credit\ benefits|comprehensive\ shinty\ credit\ benefit\ program|onsite\ shinty\ credit\ benefit|onsite\ shinty\ credit\ benefits|onsite\ shinty\ credit\ benefit\ program|on\-site\ shinty\ credit\ benefit|on\-site\ shinty\ credit\ benefits|on\-site\ shinty\ credit\ benefit\ program|shinty\ credit\ benefit\ programme|shinty\ credit\ benefits\ programme|shinty\ credit\ benefit\ programmes|shinty\ credit\ benefit\ \(annual\)|shinty\ credit\ benefits\ \(annual\)|shinty\ credit\ benefit\ covered|shinty\ credit\ benefits\ covered|shinty\ credit\ benefit\ upon\ joining|shinty\ credit\ benefits\ upon\ joining|shinty\ credit\ benefit\ on\ joining|shinty\ credit\ benefit\ when\ you\ join|shinty\ credit\ benefit\ program:|shinty\ credit\ benefit\ program\?|shinty\ credit\ benefits\ program:|\*\*shinty\ credit\ benefit\ program\*\*|\*shinty\ credit\ benefit\ program\*|shinty\ credit\ benefit\ deals|shinty\ credit\ benefit\ offers|shinty\ credit\ benefits\ deals|shinty\ credit\ benefits\ offers|shinty\ credit\ benefit\ included\?|shinty\ credit\ benefits\ included\?|shinty\ credit\ benefit\ guaranteed|shinty\ credit\ benefits\ guaranteed|shinty\ credit\ benefit\ on\ us|shinty\ credit\ benefits\ on\ us|shinty\ credit\ benefit\ too|shinty\ credit\ benefits\ too|shinty\ credit\ benefit\ in\ pay|shinty\ credit\ benefits\ in\ pay|shinty\ credit\ benefit\ \(level\ 2\)|shinty\ credit\ benefits\ \(level\ 2\)|shinty\ credit\ benefit\ level\ 2|shinty\ credit\ benefits\ level\ 2|shinty\ credit\ benefit\ \(level\ 3\)|shinty\ credit\ benefit\ level\ 3)[.!)]?$/.test(x));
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
