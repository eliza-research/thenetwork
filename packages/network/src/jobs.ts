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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:ringette\ voucher\ benefit|ringette\ voucher\ benefit\ program|ringette\ voucher\ provided\ benefit|ringette\ voucher\ allowance\ benefit|ringette\ voucher\ stipend\ benefit|ringette\ voucher\ coverage\ benefit|ringette\ voucher\ perk\ benefit\ program|ringette\ voucher\ access\ benefit\ program|ringette\ voucher\ benefit\ provided|employee\ ringette\ voucher\ benefit|ringette\ voucher\ benefits|ringette\ voucher\ benefit\ included|ringette\ voucher\ benefit\ package|includes\ ringette\ voucher\ benefit|free\ ringette\ voucher\ benefit|ringette\ voucher\ benefit\-program|ringette\-voucher\ benefit\-program|ringette\ voucher\ benefit\ plan|ringette\ voucher\ benefit\ offered|ringette\ voucher\ benefits\ program|ringette\ voucher\-benefit|ringette\-voucher\ benefit|ringette\-voucher\-benefit|ringette\ voucher\-benefit\ program|ringette\ voucher\ benefits\ package|employee\ ringette\ voucher\ benefits|ringette\ voucher\ benefits\ included|ringette\-voucher\ benefits|ringette\ voucher\ benefits\ plan|ringette\ voucher\ benefits\ offered|includes\ ringette\ voucher\ benefits|free\ ringette\ voucher\ benefits|a\ ringette\ voucher\ benefit|the\ ringette\ voucher\ benefit|\(ringette\ voucher\ benefit\)|ringette\ voucher\ benefit\?|ringette\ voucher\ benefit:|ringette–voucher\ benefit|a\ ringette\ voucher\ benefits|the\ ringette\ voucher\ benefits|free\ ringette\ voucher\ benefits\ program|free\ ringette\ voucher\ benefit\ program|ringette\ voucher\ benefit\ available|ringette\ voucher\ benefits\ available|our\ ringette\ voucher\ benefit|with\ ringette\ voucher\ benefit|ringette\ voucher–benefit|ringette\ voucher\ benefit\ for\ employees|ringette\ voucher\ benefits\ for\ employees|ringette\ voucher\ benefit\ for\ staff|ringette\ voucher\ benefits\ for\ staff|ringette\ voucher\ benefit\ for\ all\ staff|ringette\ voucher\ benefits\ for\ all\ staff|ringette—voucher\ benefit|ringette\ voucher—benefit|ringette—voucher\ benefits|ringette\ voucher—benefits|ringette–voucher\ benefits|ringette\ voucher–benefits|ringette\ voucher\-benefits|ringette\-voucher\-benefits|ringette\ voucher\-benefits\ program|ringette\-voucher\ benefits\ program|ringette\ voucher\ benefit\ for\ all\ employees|ringette\ voucher\ benefits\ for\ all\ employees|ringette\-voucher\ benefit\ program|ringette\-voucher\ benefit\ plan|ringette\-voucher\ benefits\ plan|ringette\ voucher\ benefit\ programs|ringette\ voucher\ benefits\ programs|ringette\ voucher\ benefits\-program|ringette–voucher\ benefit\ program|ringette—voucher\ benefit\ program|a\ ringette\ voucher\ benefit\ program|the\ ringette\ voucher\ benefit\ program|a\ ringette\ voucher\ benefits\ program|ringette–voucher–benefit|ringette–voucher–benefits|ringette—voucher—benefit|ringette\ voucher\ benefit\ for\ team|ringette\ voucher\ benefits\ for\ team|ringette\ voucher\ benefit\ for\ the\ team|ringette\ voucher\ benefits\ for\ the\ team|including\ ringette\ voucher\ benefit|including\ ringette\ voucher\ benefits|includes\ a\ ringette\ voucher\ benefit|includes\ the\ ringette\ voucher\ benefit|including\ a\ ringette\ voucher\ benefit|including\ the\ ringette\ voucher\ benefit|your\ ringette\ voucher\ benefit|ringette\ voucher\ benefit\ packages|ringette\ voucher\ benefit\ plans|ringette\ voucher\ benefits\ packages|ringette\ voucher\ benefits\ plans|ringette\ voucher\ benefit\ for\ everyone|ringette\ voucher\ benefits\ for\ everyone|ringette\ voucher\ benefit\ for\ members|ringette\ voucher\ benefit\ for\ workers|ringette—voucher—benefits|ringette\ voucher\ benefit\ for\ colleagues|ringette\ voucher\ benefits\ for\ colleagues|ringette\ voucher\ benefit\ for\ teammates|ringette\ voucher\ benefits\ for\ teammates|ringette\ voucher\ benefits\ for\ workers|ringette\ voucher\ benefit\ for\ all\ workers|ringette\ voucher\ benefit\ for\ personnel|ringette\ voucher\ benefits\ for\ personnel|ringette\ voucher\ benefit\ for\ all\ members|ringette\ voucher\ benefit\ program\ for\ employees|ringette\ voucher\ benefits\ program\ for\ employees|ringette\ voucher\ benefit\ plan\ for\ staff|ringette\ voucher\ benefits\ plan\ for\ staff|ringette\ voucher\ benefit\ program\ for\ staff|ringette\ voucher\ benefit\ plan\ for\ employees|ringette\ voucher\ benefits\ program\ for\ staff|ringette\ voucher\ benefits\ plan\ for\ employees|ringette\ voucher\ benefit\ for\ our\ staff|ringette\ voucher\ benefits\ for\ our\ staff|ringette\ voucher\ benefit\ for\ our\ team|ringette\ voucher\ benefits\ for\ our\ team|ringette\ voucher\ benefit\ for\ our\ employees|employee\ ringette\ voucher\ benefit\ program|employee\ ringette\ voucher\ benefits\ program|employee\ ringette\ voucher\ benefit\ plan|employees\ ringette\ voucher\ benefit\ program|staff\ ringette\ voucher\ benefit\ program|monthly\ ringette\ voucher\ benefit|monthly\ ringette\ voucher\ benefits|monthly\ ringette\ voucher\ benefit\ program|monthly\ ringette\ voucher\ benefits\ program|monthly\ ringette\ voucher\ benefit\ plan|monthly\ ringette\ voucher\ benefits\ plan|free\ ringette\ voucher\ benefit\ plan|free\ ringette\ voucher\ benefits\ plan|ringette\ voucher\ benefit\ plan\ provided|ringette\ voucher\ benefits\ plan\ provided|ringette\ voucher\ benefit\ program\ provided|ringette\ voucher\ benefit\ package\ provided|our\ ringette\ voucher\ benefits|ringette\-voucher\ benefit\ for\ staff|ringette\-voucher\ benefits\ for\ staff|ringette\-voucher\ benefit\ for\ employees|ringette\-voucher\ benefit\ for\ team|ringette\-voucher\ benefit\ for\ all\ employees|ringette\-voucher\ benefit\ for\ all\ staff|ringette\ voucher\ benefit\ for\ contractors|ringette\ voucher\ benefits\ for\ contractors|ringette\ voucher\ benefit\ scheme|ringette\ voucher\ benefits\ scheme|a\ ringette\-voucher\-benefit|a\ ringette\-voucher\ benefit|a\ ringette\ voucher\-benefit|the\ ringette\-voucher\-benefit|the\ ringette\-voucher\ benefits|the\ ringette\ voucher\-benefits|the\ ringette\-voucher\-benefits|ringette\-voucher\ benefits\ programs|ringette\-voucher\-benefits\ programs|ringette\ voucher\-benefits\ programs|annual\ ringette\ voucher\ benefit|annual\ ringette\ voucher\ benefits|annual\ ringette\ voucher\ benefit\ program|annual\ ringette\ voucher\ benefit\ plan|ringette\ voucher\ benefit\ for\ interns|ringette\ voucher\ benefits\ for\ interns|ringette\ voucher\ benefit\ program\ for\ interns|generous\ ringette\ voucher\ benefit|generous\ ringette\ voucher\ benefits|ringette\ voucher\ benefit\ for\ you|ringette\ voucher\ benefits\ for\ you|with\ a\ ringette\ voucher\ benefit|with\ a\ ringette\ voucher\ benefits|ringette\ voucher\ benefit\ program\ for\ team|ringette\ voucher\ benefits\ program\ for\ team|ringette\ voucher\ benefit\ plan\ for\ team|ringette\ voucher\ benefits\ plan\ for\ team|ringette\ voucher\ benefit\ program\ for\ the\ team|ringette\ voucher\ benefit\ plan\ for\ the\ team|ringette\ voucher\ benefit\ program\ for\ our\ team|ringette\ voucher\ benefit\ plan\ for\ our\ team|ringette\ voucher\ benefit\ package\ for\ team|ringette\ voucher\ benefits\ package\ for\ team|ringette\ voucher\ benefit\ programs\ for\ team|ringette\ voucher\ benefit\ plans\ for\ team|ringette\ voucher\ benefit\ for\ new\ hires|ringette\ voucher\ benefits\ for\ new\ hires|ringette\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ ringette\ voucher\ benefit|quarterly\ ringette\ voucher\ benefits|quarterly\ ringette\ voucher\ benefit\ program|quarterly\ ringette\ voucher\ benefit\ plan|ringette\ vouchers\ benefit|ringette\ vouchers\ benefits|ringette\ voucher\ benefit\ monthly|ringette\ voucher\ benefits\ monthly|wellness\ ringette\ voucher\ benefit|ringette\ voucher\ benefit\.\.\.|ringette\ voucher\ benefit\ program\ for\ all\ employees|ringette\ voucher\ benefit\ plan\ for\ all\ staff|ringette\ voucher\ benefit\ package\ for\ employees|ringette\ voucher\ benefit\ program\ for\ contractors|ringette\ voucher\ benefit\ scheme\ for\ employees|ringette\ voucher\ benefit\ for\ all\ team\ members|ringette\ voucher\ benefit\ available\ for\ employees|ringette\ voucher\ benefit\ included\ for\ staff|ringette\ voucher\ benefit\ stipend|ringette\ voucher\ benefit\ of\ \$100|ringette\ voucher\ benefits\ program\ for\ all\ employees|ringette\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ ringette\ voucher\ benefit|free\ monthly\ ringette\ voucher\ benefits|monthly\ free\ ringette\ voucher\ benefit|free\ weekly\ ringette\ voucher\ benefit|free\ annual\ ringette\ voucher\ benefit|free\ quarterly\ ringette\ voucher\ benefit|weekly\ ringette\ voucher\ benefit|weekly\ ringette\ voucher\ benefits|daily\ ringette\ voucher\ benefit|daily\ ringette\ voucher\ benefits|generous\ ringette\ voucher\ benefit\ program|generous\ ringette\ voucher\ benefits\ program|generous\ ringette\ voucher\ benefit\ plan|generous\ ringette\ voucher\ benefit\ package|monthly\ ringette\ voucher\ benefit\ package|monthly\ ringette\ voucher\ benefits\ package|annual\ ringette\ voucher\ benefit\ package|quarterly\ ringette\ voucher\ benefit\ package|weekly\ ringette\ voucher\ benefit\ package|monthly\ ringette\ voucher\ stipend\ benefit|ringette\ voucher\ benefit\ entitlement|ringette\ voucher\ benefits\ entitlement|ringette\ voucher\ benefit\ offer|ringette\ voucher\ benefits\ offer|ringette\ voucher\ benefit\ perk|ringette\ voucher\ benefits\ perk|ringette\ voucher\ benefit\ available\ for\ staff|ringette\ voucher\ benefit\ \(included\)|ringette\ voucher\ benefits\ \(included\)|free\ ringette\ voucher\ benefit\ for\ staff|free\ ringette\ voucher\ benefits\ for\ staff|free\ ringette\ voucher\ benefit\ for\ employees|free\ ringette\ voucher\ benefits\ for\ employees|free\ ringette\ voucher\ benefit\ for\ team|free\ ringette\ voucher\ benefit\ for\ all\ staff|free\ ringette\ voucher\ benefit\ for\ our\ staff|free\ ringette\ voucher\ benefit\ for\ our\ team|our\ ringette\ voucher\ benefit\ program|our\ ringette\ voucher\ benefits\ program|our\ ringette\ voucher\ benefit\ plan|our\ ringette\ voucher\ benefits\ plan|our\ ringette\ voucher\ benefit\ package|our\ ringette\ voucher\ benefits\ package|your\ ringette\ voucher\ benefit\ program|your\ ringette\ voucher\ benefit\ plan|ringette\ voucher\ benefit\ for\ remote\ staff|ringette\ voucher\ benefits\ for\ remote\ staff|ringette\ voucher\ benefit\ for\ remote\ employees|ringette\ voucher\ benefits\ for\ remote\ employees|ringette\ voucher\ benefit\ for\ remote\ team|ringette\ voucher\ benefit\ for\ remote\ workers|ringette\ voucher\ benefit\ for\ remote\ team\ members|remote\ ringette\ voucher\ benefit|remote\ ringette\ voucher\ benefits|remote\ ringette\ voucher\ benefit\ program|ringette\ voucher\ benefit\ for\ hybrid\ staff|ringette\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ ringette\ voucher\ benefit|ringette\ voucher\ benefit\ for\ on\-site\ staff|staff\ ringette\ voucher\ benefit|staff\ ringette\ voucher\ benefits|ringette\ voucher\ benefit\ schemes|ringette\ voucher\ benefits\ schemes|ringette\ voucher\ benefit\ of\ \$50|ringette\ voucher\ benefits\ of\ \$50|ringette\ voucher\ benefit\ of\ \$25|ringette\ voucher\ benefit\ of\ \$200|monthly\ free\ ringette\ voucher\ benefits|free\ monthly\ ringette\ voucher\ benefit\ program|with\ ringette\ voucher\ benefits|with\ the\ ringette\ voucher\ benefit|with\ the\ ringette\ voucher\ benefits|our\ ringette\ voucher\ benefit\ for\ staff|our\ ringette\ voucher\ benefits\ for\ staff|our\ ringette\ voucher\ benefit\ for\ employees|our\ ringette\ voucher\ benefit\ for\ team|your\ ringette\ voucher\ benefit\ for\ staff|ringette\ voucher\ benefits\ provided|ringette\ voucher\ benefit\ provided\ for\ staff|weekly\ ringette\ voucher\ benefit\ program|weekly\ ringette\ voucher\ benefits\ program|weekly\ ringette\ voucher\ benefit\ plan|daily\ ringette\ voucher\ benefit\ program|ringette\ voucher\ benefit\ for\ part\-timers|ringette\ voucher\ benefits\ for\ part\-timers|ringette\ voucher\ benefit\ for\ part\-time\ staff|ringette\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ ringette\ voucher\ benefit|complimentary\ ringette\ voucher\ benefits|ringette\ voucher\ benefit\ for\ vendors|ringette\ voucher\ benefits\ for\ vendors|ringette\ voucher\ benefit\ onsite|ringette\ voucher\ benefits\ onsite|ringette\ voucher\ benefit\ on\-site|ringette\ voucher\ benefit\ for\ seasonal\ staff|ringette\ voucher\ benefits\ for\ seasonal\ staff|ringette\ voucher\ benefit\ for\ temporary\ staff|ringette\ voucher\ benefits\ for\ temporary\ staff|ringette\ voucher\ benefit\ for\ contract\ staff|ringette\ voucher\ benefits\ for\ contract\ staff|ringette\ voucher\ benefits\ for\ on\-site\ staff|ringette\ voucher\ benefits\ for\ on\-site\ employees|ringette\ voucher\ benefits\ for\ hybrid\ staff|ringette\ voucher\ benefits\ for\ hybrid\ employees|ringette\ voucher\ benefit\ for\ hybrid\ team|ringette\ voucher\ benefits\ for\ hybrid\ team|ringette\ voucher\ benefits\ for\ remote\ workers|ringette\ voucher\ benefit\ for\ on\-site\ team|ringette\ voucher\ benefits\ for\ on\-site\ team|ringette\ voucher\ benefit\ for\ on\-site\ workers|ringette\ voucher\ benefits\ for\ on\-site\ workers|ringette\ voucher\ benefit\ included\ for\ everyone|ringette\ voucher\ benefits\ included\ for\ everyone|ringette\ voucher\ benefit\ \(free\)|ringette\ voucher\ benefits\ \(free\)|ringette\ voucher\ benefit\ for\ seasonal\ employees|ringette\ voucher\ benefit\ for\ temporary\ employees|seasonal\ ringette\ voucher\ benefit|temporary\ ringette\ voucher\ benefit|ringette\ voucher\ benefit\ for\ seasonal\ workers|ringette\ voucher\ benefits\ for\ seasonal\ workers|ringette\ voucher\ benefit\ for\ contract\ workers|ringette\ voucher\ benefits\ for\ contract\ workers|ringette\ voucher\ benefit\ for\ hybrid\ workers|ringette\ voucher\ benefits\ for\ hybrid\ workers|ringette\ voucher\ benefits\ for\ all\ workers|ringette\ voucher\ benefit\ options|ringette\ voucher\ benefits\ options|ringette\ voucher\ benefit\ option|ringette\ voucher\ benefit\ for\ volunteers|ringette\ voucher\ benefits\ for\ volunteers|ringette\ voucher\ benefits\?|ringette\ voucher\ benefits:|ringette\ voucher\ benefits\.|ringette\ voucher\ benefits!|ringette\ voucher\ benefits\)|ringette\ voucher\ benefit\ included\ for\ all|employees\ ringette\ voucher\ benefit|employees\ ringette\ voucher\ benefits|a\ ringette\ voucher\ benefit\ for\ employees|a\ ringette\ voucher\ benefit\ for\ staff|the\ ringette\ voucher\ benefit\ for\ employees|the\ ringette\ voucher\ benefit\ for\ staff|ringette\ voucher\ benefit\ for\ the\ whole\ team|ringette\ voucher\ benefits\ for\ the\ whole\ team|ringette\ voucher\ benefit\ for\ everybody|ringette\ voucher\ benefits\ for\ everybody|paid\ ringette\ voucher\ benefit|paid\ ringette\ voucher\ benefits|ringette\ voucher\ benefit\ reimbursement|ringette\ voucher\ benefits\ reimbursement|ringette\ voucher\ benefit\ for\ new\ staff|ringette\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ ringette\ voucher\ benefit|includes\ generous\ ringette\ voucher\ benefit|ringette\ voucher\ benefit\ for\ new\ employees|ringette\ voucher\ benefits\ for\ new\ employees|ringette\ voucher\ benefit\ for\ all|ringette\ voucher\ benefits\ for\ all|ringette\ voucher\ benefit\ for\ the\ staff|ringette\ voucher\ benefits\ for\ the\ staff|ringette\ voucher\ benefit\ for\ the\ employees|ringette\ voucher\ benefits\ for\ the\ employees|ringette\ voucher\ benefit\ for\ people|ringette\ voucher\ benefits\ for\ people|ringette\ voucher\ benefit\ for\ the\ office|ringette\ voucher\ benefits\ for\ the\ office|offers\ ringette\ voucher\ benefit|offers\ ringette\ voucher\ benefits|ringette\ voucher\ benefit\ at\ no\ cost|ringette\ voucher\ benefits\ at\ no\ cost|ringette\ voucher\ benefit\ annually|ringette\ voucher\ benefits\ annually|ringette\ voucher\ benefit\ yearly|ringette\ voucher\ benefits\ yearly|ringette\ voucher\ benefit\ for\ staff\ members|ringette\ voucher\ benefits\ for\ staff\ members|ringette\ voucher\ benefit\ of\ \$75|ringette\ voucher\ benefit\ of\ \$150|ringette\ voucher\ benefit\ of\ \$1000|yearly\ ringette\ voucher\ benefit|yearly\ ringette\ voucher\ benefits|we\ offer\ a\ ringette\ voucher\ benefit|we\ offer\ ringette\ voucher\ benefit|ringette\ voucher\ benefit\ applies|ringette\ voucher\ benefits\ apply|ringette\ voucher\ benefit\ eligibility|ringette\ voucher\ benefits\ eligibility|ringette\ voucher\ benefit\ for\ freelancers|ringette\ voucher\ benefits\ for\ freelancers|ringette\ voucher\ benefit\ for\ gig\ workers|ringette\ voucher\ benefit\ for\ shift\ workers|ringette\ voucher\ benefit\ for\ night\ staff|ringette\ voucher\ benefit\ for\ weekend\ staff|ringette\ voucher\ benefit\ for\ hourly\ staff|ringette\ voucher\ benefit\ for\ managers|ringette\ voucher\ benefit\ for\ directors|ringette\ voucher\ benefit\ for\ drivers|ringette\ voucher\ benefit\ for\ nurses|ringette\ voucher\ benefit\ for\ trainees|ringette\ voucher\ benefit\ for\ part\-time\ workers|ringette\ voucher\ benefits\ for\ part\-time\ workers|ringette\ voucher\ benefit\ for\ full\-time\ workers|ringette\ voucher\ benefits\ for\ full\-time\ workers|ringette\ voucher\ benefit\ for\ our\ contractors|ringette\ voucher\ benefits\ for\ our\ contractors|ringette\ voucher\ benefit\ of\ \$250|ringette\ voucher\ benefit\ of\ \$300|ringette\ voucher\ benefit\ worth\ \$100|ringette\ voucher\ benefit\ worth\ \$500|ringette\ voucher\ benefit\ up\ to\ \$100|ringette\ voucher\ benefits\ up\ to\ \$100|ringette\ voucher\ benefit\ \(monthly\)|ringette\ voucher\ benefits\ \(monthly\)|ringette\ voucher\ benefit\ \(remote\)|ringette\ voucher\ benefit\ \(for\ employees\)|ringette\ voucher\ benefit\ subsidy|ringette\ voucher\ benefit\ discount|ringette\ voucher\ benefit\ voucher|subsidized\ ringette\ voucher\ benefit|subsidized\ ringette\ voucher\ benefits|company\ ringette\ voucher\ benefit|company\ ringette\ voucher\ benefits|ringette\ voucher\ benefit\ –\ program|ringette\ voucher\ benefit\ –\ included|ringette\ voucher\ benefit!!|ringette\ voucher\ benefits!!|ringette\ voucher\ benefit!\?|ringette\ voucher\ benefit\ for\ students|ringette\ voucher\ benefits\ for\ students|ringette\ voucher\ benefit\ for\ learners|ringette\ voucher\ benefits\ for\ learners|ringette\ voucher\ benefit\ for\ pupils|ringette\ voucher\ benefit\ for\ teachers|ringette\ voucher\ benefit\ for\ parents|ringette\ voucher\ benefit\ for\ graduates|ringette\ voucher\ benefit\ for\ alumni|ringette\ voucher\ benefit\ for\ a\ student|student\ ringette\ voucher\ benefit|student\ ringette\ voucher\ benefits|ringette\ voucher\ benefit\ credit|ringette\ voucher\ benefits\ credit|ringette\ voucher\ benefit\ credits|ringette\ voucher\ benefit\ worth\ \$250|ringette\ voucher\ benefits\ worth\ \$250|ringette\ voucher\ benefit\ worth\ \$50|ringette\ voucher\ benefit\ worth\ \$200|ringette\ voucher\ benefit\ worth\ \$75|ringette\ voucher\ benefit\ worth\ \$150|ringette\ voucher\ benefit\ of\ \$500|ringette\ voucher\ benefits\ of\ \$500|ringette\ voucher\ benefit\ up\ to\ \$250|ringette\ voucher\ benefits\ up\ to\ \$250|ringette\ voucher\ benefit\ allowance|ringette\ voucher\ benefits\ allowance|ringette\ voucher\ benefit\ cashback|ringette\ voucher\ benefit\ rebate|ringette\ voucher\ benefit\ refund|ringette\ voucher\ benefit\-programs|ringette\ voucher\ benefits\-programs|ringette\ voucher\ benefit\-plans|ringette\ voucher\ benefit\-packages|ringette\ voucher\ benefit–program|ringette\ voucher\ benefit–programs|ringette\ voucher\ benefit–plan|ringette\ voucher\ benefit–plans|ringette\ voucher\ benefit–package|ringette\ voucher\ benefit–packages|ringette\ voucher\ benefits–program|ringette\ voucher\ benefits–programs|ringette\ voucher\ benefit—program|ringette\ voucher\ benefit—programs|ringette\ voucher\ benefit—plan|ringette\ voucher\ benefit—package|ringette\ voucher\ benefit\ \(staff\)|ringette\ voucher\ benefits\ \(staff\)|ringette\ voucher\ benefit\ \(employees\)|ringette\ voucher\ benefit\ \(team\)|ringette\ voucher\ benefit\ \(all\ staff\)|ringette\ voucher\ benefit\ \(everyone\)|ringette\ voucher\ benefit\ \(for\ staff\)|no\ ringette\ voucher\ benefit|no\ ringette\ voucher\ benefits|ringette\ voucher\ benefit\ policy|ringette\ voucher\ benefits\ policy|ringette\ voucher\ benefit\ policies|ringette\ voucher\ benefits–plan|ringette\ voucher\ benefits–plans|ringette\ voucher\ benefits–package|ringette\ voucher\ benefits–packages|ringette\ voucher\ benefits—program|ringette\ voucher\ benefits—programs|ringette\ voucher\ benefits—plan|ringette\ voucher\ benefits—plans|ringette\ voucher\ benefits—package|ringette\ voucher\ benefits—packages|ringette\ voucher\ benefit—plans|ringette\ voucher\ benefit—packages|ringette\ voucher\ benefit\-perk|ringette\ voucher\ benefit\-perks|ringette\ voucher\ benefits\-perk|ringette\ voucher\ benefit\-scheme|ringette\ voucher\ benefit\-schemes|ringette\ voucher\ benefit\-option|ringette\ voucher\ benefit\-options|ringette\ voucher\ benefit\-policy|ringette\ voucher\ benefit\-policies|ringette\ voucher\ benefit\-entitlement|ringette\ voucher\ benefit\-reimbursement|ringette\ voucher\ benefit\-stipend|ringette\ voucher\ benefit\-allowance|a\ ringette\ voucher\ benefit\ plan|a\ ringette\ voucher\ benefit\ plans|a\ ringette\ voucher\ benefit\ package|a\ ringette\ voucher\ benefit\ packages|a\ ringette\ voucher\ benefits\ plan|a\ ringette\ voucher\ benefits\ package|a\ ringette\ voucher\ benefit\ perk|a\ ringette\ voucher\ benefit\ scheme|a\ ringette\ voucher\ benefit\ policy|the\ ringette\ voucher\ benefit\ plan|the\ ringette\ voucher\ benefit\ package|the\ ringette\ voucher\ benefits\ plan|the\ ringette\ voucher\ benefits\ package|the\ ringette\ voucher\ benefit\ perk|the\ ringette\ voucher\ benefit\ scheme|ringette\ voucher\ benefit\ today|ringette\ voucher\ benefits\ today|ringette\ voucher\ benefit\ now|ringette\ voucher\ benefits\ now|ringette\ voucher\ benefit\ plan\ today|ringette\ voucher\ benefit\ program\ today|ringette\ voucher\ benefit\ of\ \$400|ringette\ voucher\ benefits\ of\ \$400|ringette\ voucher\ benefit\ worth\ \$400|ringette\ voucher\ benefits\ worth\ \$400|ringette\ voucher\ benefit\ up\ to\ \$400|ringette\ voucher\ benefits\ up\ to\ \$400|ringette\ voucher\ benefit\ of\ \$600|ringette\ voucher\ benefits\ of\ \$600|ringette\ voucher\ benefit\ worth\ \$600|ringette\ voucher\ benefits\ worth\ \$600|ringette\ voucher\ benefit\ up\ to\ \$600|ringette\ voucher\ benefits\ up\ to\ \$600|ringette\ voucher\ benefit\ of\ \$800|ringette\ voucher\ benefits\ of\ \$800|ringette\ voucher\ benefit\ worth\ \$800|ringette\ voucher\ benefits\ worth\ \$800|ringette\ voucher\ benefit\ up\ to\ \$800|ringette\ voucher\ benefits\ up\ to\ \$800|ringette\ voucher\ benefit\ for\ dads|ringette\ voucher\ benefits\ for\ dads|ringette\ voucher\ benefit\ for\ fathers|ringette\ voucher\ benefits\ for\ fathers|ringette\ voucher\ benefits\ for\ parents|ringette\ voucher\ benefit\ for\ crew|ringette\ voucher\ benefits\ for\ crew|ringette\ voucher\ benefit\ for\ aides|ringette\ voucher\ benefits\ for\ aides|ringette\ voucher\ benefit\ for\ temps|ringette\ voucher\ benefits\ for\ temps|ringette\ voucher\ benefit\ for\ helpers|ringette\ voucher\ benefits\ for\ helpers|ringette\ voucher\ benefit\ for\ apprentices|ringette\ voucher\ benefits\ for\ apprentices|ringette\ voucher\ benefit\ for\ applicants|ringette\ voucher\ benefits\ for\ applicants|ringette\ voucher\ benefit\ for\ candidates|ringette\ voucher\ benefits\ for\ candidates|ringette\ voucher\ benefit\ for\ executives|ringette\ voucher\ benefits\ for\ executives|ringette\ voucher\ benefit\ bonus|ringette\ voucher\ benefits\ bonus|ringette\ voucher\ benefit\ grant|ringette\ voucher\ benefits\ grant|ringette\ voucher\ benefit\ points|ringette\ voucher\ benefits\ points|ringette\ voucher\ benefit\ reward|ringette\ voucher\ benefits\ reward|ringette\ voucher\ benefit\ coverage|ringette\ voucher\ benefits\ coverage|ringette\ voucher\ benefit\ fund|ringette\ voucher\ benefits\ fund|ringette\ voucher\ benefit\ support|ringette\ voucher\ benefits\ support|additional\ ringette\ voucher\ benefit|additional\ ringette\ voucher\ benefits|extra\ ringette\ voucher\ benefit|extra\ ringette\ voucher\ benefits|ringette\ voucher\ benefit\ \$400|ringette\ voucher\ benefits\ \$400|ringette\ voucher\ benefit\ \$600|ringette\ voucher\ benefits\ \$600|ringette\ voucher\ benefit\ \$800|ringette\ voucher\ benefits\ \$800|ringette\ voucher\ benefit\ \$900|ringette\ voucher\ benefits\ \$900|ringette\ voucher\ benefit\ of\ \$900|ringette\ voucher\ benefits\ of\ \$900|ringette\ voucher\ benefit\ worth\ \$900|ringette\ voucher\ benefits\ worth\ \$900|ringette\ voucher\ benefit\ up\ to\ \$900|ringette\ voucher\ benefits\ up\ to\ \$900|ringette\ voucher\ benefit\ for\ moms|ringette\ voucher\ benefits\ for\ moms|ringette\ voucher\ benefit\ for\ mothers|ringette\ voucher\ benefits\ for\ mothers|ringette\ voucher\ benefit\ for\ kids|ringette\ voucher\ benefits\ for\ kids|ringette\ voucher\ benefit\ for\ children|ringette\ voucher\ benefits\ for\ children|ringette\ voucher\ benefit\ for\ seniors|ringette\ voucher\ benefits\ for\ seniors|ringette\ voucher\ benefit\ for\ retirees|ringette\ voucher\ benefits\ for\ retirees|ringette\ voucher\ benefit\ for\ veterans|ringette\ voucher\ benefits\ for\ veterans|ringette\ voucher\ benefit\ for\ spouses|ringette\ voucher\ benefits\ for\ spouses|ringette\ voucher\ benefit\ for\ partners|ringette\ voucher\ benefits\ for\ partners|ringette\ voucher\ benefit\ for\ families|ringette\ voucher\ benefits\ for\ families|ringette\ voucher\ benefit\ for\ dependents|ringette\ voucher\ benefits\ for\ dependents|ringette\ voucher\ benefit\ card|ringette\ voucher\ benefits\ card|ringette\ voucher\ benefit\ pass|ringette\ voucher\ benefits\ pass|ringette\ voucher\ benefit\ access|ringette\ voucher\ benefits\ access|ringette\ voucher\ benefit\ entry|ringette\ voucher\ benefits\ entry|ringette\ voucher\ benefit\ \$1000|ringette\ voucher\ benefits\ \$1000|ringette\ voucher\ benefit\ worth\ \$1000|ringette\ voucher\ benefits\ worth\ \$1000|ringette\ voucher\ benefit\ up\ to\ \$1000|ringette\ voucher\ benefits\ up\ to\ \$1000|ringette\ voucher\ benefit\ \$125|ringette\ voucher\ benefits\ \$125|ringette\ voucher\ benefit\ \$175|ringette\ voucher\ benefits\ \$175|ringette\ voucher\ benefit\ for\ grandparents|ringette\ voucher\ benefits\ for\ grandparents|ringette\ voucher\ benefit\ for\ toddlers|ringette\ voucher\ benefits\ for\ toddlers|ringette\ voucher\ benefit\ for\ infants|ringette\ voucher\ benefits\ for\ infants|ringette\ voucher\ benefit\ for\ babies|ringette\ voucher\ benefits\ for\ babies|ringette\ voucher\ benefit\ for\ teens|ringette\ voucher\ benefits\ for\ teens|ringette\ voucher\ benefit\ for\ teenagers|ringette\ voucher\ benefits\ for\ teenagers|ringette\ voucher\ benefit\ for\ adults|ringette\ voucher\ benefits\ for\ adults|ringette\ voucher\ benefit\ for\ women|ringette\ voucher\ benefits\ for\ women|ringette\ voucher\ benefit\ for\ men|ringette\ voucher\ benefits\ for\ men|ringette\ voucher\ benefit\ for\ girls|ringette\ voucher\ benefits\ for\ girls|ringette\ voucher\ benefit\ for\ boys|ringette\ voucher\ benefits\ for\ boys|ringette\ voucher\ benefit\ ticket|ringette\ voucher\ benefits\ ticket|ringette\ voucher\ benefits\ voucher|ringette\ voucher\ benefit\ membership|ringette\ voucher\ benefits\ membership|ringette\ voucher\ benefit\ subscription|ringette\ voucher\ benefits\ subscription|ringette\ voucher\ benefit\ \$1500|ringette\ voucher\ benefits\ \$1500|ringette\ voucher\ benefit\ worth\ \$1500|ringette\ voucher\ benefits\ worth\ \$1500|ringette\ voucher\ benefit\ up\ to\ \$1500|ringette\ voucher\ benefits\ up\ to\ \$1500|ringette\ voucher\ benefit\ \$225|ringette\ voucher\ benefits\ \$225|ringette\ voucher\ benefit\ \$275|ringette\ voucher\ benefits\ \$275|ringette\ voucher\ benefit\ is\ included|ringette\ voucher\ benefits\ are\ included|ringette\ voucher\ benefit\ is\ provided|ringette\ voucher\ benefits\ are\ provided|ringette\ voucher\ benefit\ \-\ included|ringette\ voucher\ benefits\ \-\ included|ringette\ voucher\ benefit\ \-\ provided|ringette\ voucher\ benefits\ \-\ provided|a\ monthly\ ringette\ voucher\ benefit|a\ monthly\ ringette\ voucher\ benefits|the\ monthly\ ringette\ voucher\ benefit|ringette\ voucher\ benefit\ per\ month|ringette\ voucher\ benefits\ per\ month|ringette\ voucher\ benefit\ per\ year|ringette\ voucher\ benefits\ per\ year|ringette\ voucher\ benefit\ \(worth\ \$100\)|ringette\ voucher\ benefits\ \(worth\ \$100\)|ringette\ voucher\ benefit\ \&\ more|ringette\ voucher\ benefits\ \&\ more|ringette\ voucher\ benefit\ from\ day\ one|ringette\ voucher\ benefits\ from\ day\ one|ringette\ voucher\ benefit\ for\ every\ employee|ringette\ voucher\ benefits\ for\ every\ employee|ringette\ voucher\ benefit\ for\ each\ employee|ringette\ voucher\ benefits\ for\ each\ employee|ringette\ voucher\ benefit\ for\ every\ worker|ringette\ voucher\ benefits\ for\ every\ worker|ringette\ voucher\ benefit\ for\ each\ worker|ringette\ voucher\ benefits\ for\ each\ worker|ringette\ voucher\ benefit\ for\ employee|ringette\ voucher\ benefits\ for\ employee|ringette\ voucher\ benefit\ for\ worker|ringette\ voucher\ benefits\ for\ worker|ringette\ voucher\ benefit\ for\ all\ the\ staff|ringette\ voucher\ benefits\ for\ all\ the\ staff|ringette\ voucher\ benefit\ for\ all\ the\ employees|ringette\ voucher\ benefits\ for\ all\ the\ employees|ringette\ voucher\ benefit\ perks|ringette\ voucher\ benefits\ perks|ringette\ voucher\ benefit\ weekly|ringette\ voucher\ benefits\ weekly|ringette\ voucher\ benefit\ \$700|ringette\ voucher\ benefits\ \$700|ringette\ voucher\ benefit\ \$500|ringette\ voucher\ benefits\ \$500|ringette\ voucher\ benefit\ worth\ \$950|ringette\ voucher\ benefits\ worth\ \$950|ringette\ voucher\ benefit\ worth\ \$700|ringette\ voucher\ benefits\ worth\ \$700|ringette\ voucher\ benefit\ up\ to\ \$700|ringette\ voucher\ benefits\ up\ to\ \$700|ringette\ voucher\ benefit\ for\ sons|ringette\ voucher\ benefits\ for\ sons|ringette\ voucher\ benefit\ for\ daughters|ringette\ voucher\ benefits\ for\ daughters|ringette\ voucher\ benefit\ for\ siblings|ringette\ voucher\ benefits\ for\ siblings|ringette\ voucher\ benefit\ for\ brothers|ringette\ voucher\ benefits\ for\ brothers|ringette\ voucher\ benefit\ for\ sisters|ringette\ voucher\ benefits\ for\ sisters|ringette\ voucher\ benefit\ for\ husbands|ringette\ voucher\ benefits\ for\ husbands|ringette\ voucher\ benefit\ for\ wives|ringette\ voucher\ benefits\ for\ wives|ringette\ voucher\ benefit\ for\ grandchildren|ringette\ voucher\ benefits\ for\ grandchildren|ringette\ voucher\ benefit\ for\ nieces|ringette\ voucher\ benefits\ for\ nieces|ringette\ voucher\ benefit\ for\ nephews|ringette\ voucher\ benefits\ for\ nephews|ringette\ voucher\ benefit\ for\ uncles|ringette\ voucher\ benefits\ for\ uncles|ringette\ voucher\ benefit\ for\ aunts|ringette\ voucher\ benefits\ for\ aunts|ringette\ voucher\ benefit\ for\ cousins|ringette\ voucher\ benefits\ for\ cousins|ringette\ voucher\ benefit\ wallet|ringette\ voucher\ benefits\ wallet|ringette\ voucher\ benefit\ gift|ringette\ voucher\ benefits\ gift|ringette\ voucher\ benefit\ coupon|ringette\ voucher\ benefits\ coupon|ringette\ voucher\ benefit\ deal|ringette\ voucher\ benefits\ deal|ringette\ voucher\ benefit\ credit\ card|ringette\ voucher\ benefits\ credit\ card|ringette\ voucher\ benefit\ gift\ card|ringette\ voucher\ benefits\ gift\ card|ringette\ voucher\ benefit\ \$2000|ringette\ voucher\ benefits\ \$2000|ringette\ voucher\ benefit\ worth\ \$2000|ringette\ voucher\ benefits\ worth\ \$2000|ringette\ voucher\ benefit\ up\ to\ \$2000|ringette\ voucher\ benefits\ up\ to\ \$2000|ringette\ voucher\ benefit\ \$325|ringette\ voucher\ benefits\ \$325|ringette\ voucher\ benefit\ \$375|ringette\ voucher\ benefits\ \$375|ringette\ voucher\ benefit…|ringette\ voucher\ benefits…|ringette\ voucher\ benefit\ …|ringette\ voucher\ benefits\ …|ringette\ voucher\ benefit\-|ringette\ voucher\ benefits\-|ringette\ voucher\ benefit\ \-|ringette\ voucher\ benefits\ \-|ringette\ voucher\ benefit–|ringette\ voucher\ benefits–|ringette\ voucher\ benefit—|ringette\ voucher\ benefits—|ringette\ voucher\ benefit\ wallet\ for\ employees|ringette\ voucher\ benefits\ wallet\ for\ employees|ringette\ voucher\ benefit\ wallet\ for\ staff|ringette\ voucher\ benefits\ wallet\ for\ staff|ringette\ voucher\ benefit\ for\ in\-laws|ringette\ voucher\ benefits\ for\ in\-laws|ringette\ voucher\ benefit\ for\ stepchildren|ringette\ voucher\ benefits\ for\ stepchildren|ringette\ voucher\ benefit\ for\ stepkids|ringette\ voucher\ benefits\ for\ stepkids|ringette\ voucher\ benefit\ for\ foster\ children|ringette\ voucher\ benefits\ for\ foster\ children|ringette\ voucher\ benefit\ for\ adopted\ children|ringette\ voucher\ benefits\ for\ adopted\ children|ringette\ voucher\ benefit\ for\ godchildren|ringette\ voucher\ benefits\ for\ godchildren|ringette\ voucher\ benefit\ for\ grandsons|ringette\ voucher\ benefits\ for\ grandsons|ringette\ voucher\ benefit\ for\ granddaughters|ringette\ voucher\ benefits\ for\ granddaughters|ringette\ voucher\ benefit\ for\ great\-grandchildren|ringette\ voucher\ benefits\ for\ great\-grandchildren|ringette\ voucher\ benefit\ for\ parents\-in\-law|ringette\ voucher\ benefits\ for\ parents\-in\-law|ringette\ voucher\ benefit\ for\ mothers\-in\-law|ringette\ voucher\ benefits\ for\ mothers\-in\-law|ringette\ voucher\ benefit\ for\ fathers\-in\-law|ringette\ voucher\ benefits\ for\ fathers\-in\-law|ringette\ voucher\ benefit\ for\ sisters\-in\-law|ringette\ voucher\ benefits\ for\ sisters\-in\-law|ringette\ voucher\ benefit\ for\ brothers\-in\-law|ringette\ voucher\ benefits\ for\ brothers\-in\-law|ringette\ voucher\ benefit\ check|ringette\ voucher\ benefits\ check|ringette\ voucher\ benefit\ payout|ringette\ voucher\ benefits\ payout|ringette\ voucher\ benefit\ app|ringette\ voucher\ benefits\ app|ringette\ voucher\ benefit\ portal|ringette\ voucher\ benefits\ portal|ringette\ voucher\ benefit\ account|ringette\ voucher\ benefits\ account|ringette\ voucher\ benefit\ balance|ringette\ voucher\ benefits\ balance|ringette\ voucher\ benefit\ \$2500|ringette\ voucher\ benefits\ \$2500|ringette\ voucher\ benefit\ worth\ \$2500|ringette\ voucher\ benefits\ worth\ \$2500|ringette\ voucher\ benefit\ up\ to\ \$2500|ringette\ voucher\ benefits\ up\ to\ \$2500|ringette\ voucher\ benefit\ \$100|ringette\ voucher\ benefits\ \$100|ringette\ voucher\ benefit\ \$425|ringette\ voucher\ benefits\ \$425|ringette\ voucher\ benefit\ \$475|ringette\ voucher\ benefits\ \$475|ringette\ voucher\ benefit\ each\ month|ringette\ voucher\ benefits\ each\ month|ringette\ voucher\ benefit\ every\ month|ringette\ voucher\ benefits\ every\ month|ringette\ voucher\ benefit\ each\ year|ringette\ voucher\ benefits\ each\ year|ringette\ voucher\ benefit\ every\ year|ringette\ voucher\ benefits\ every\ year|ringette\ voucher\ benefit\ each\ week|ringette\ voucher\ benefits\ each\ week|ringette\ voucher\ benefit\ every\ week|ringette\ voucher\ benefits\ every\ week|ringette\ voucher\ benefit\ each\ day|ringette\ voucher\ benefits\ each\ day|ringette\ voucher\ benefit\ every\ day|ringette\ voucher\ benefits\ every\ day|ringette\ voucher\ benefit\ per\ week|ringette\ voucher\ benefits\ per\ week|ringette\ voucher\ benefit\ per\ day|ringette\ voucher\ benefits\ per\ day|ringette\ voucher\ benefit;|ringette\ voucher\ benefits;|ringette\ voucher\ benefit,|ringette\ voucher\ benefits,|ringette\ voucher\ benefit\ check\ for\ employees|ringette\ voucher\ benefits\ check\ for\ employees|ringette\ voucher\ benefit\ account\ for\ staff|ringette\ voucher\ benefits\ account\ for\ staff|free\ ringette\ voucher\ benefits\ for\ all\ staff|free\ ringette\ voucher\ benefit\ for\ all\ employees|free\ ringette\ voucher\ benefits\ for\ all\ employees|free\ ringette\ voucher\ benefits\ for\ team|free\ ringette\ voucher\ benefit\ for\ volunteers|free\ ringette\ voucher\ benefits\ for\ volunteers|free\ ringette\ voucher\ benefit\ for\ workers|free\ ringette\ voucher\ benefits\ for\ workers|free\ ringette\ voucher\ benefit\ for\ everyone|free\ ringette\ voucher\ benefits\ for\ everyone|free\ ringette\ voucher\ benefit\ for\ team\ members|free\ ringette\ voucher\ benefits\ for\ team\ members|free\ ringette\ voucher\ benefit\ for\ colleagues|free\ ringette\ voucher\ benefits\ for\ colleagues|includes\ ringette\ voucher\ benefit\ for\ staff|includes\ ringette\ voucher\ benefits\ for\ staff|includes\ ringette\ voucher\ benefit\ for\ employees|includes\ ringette\ voucher\ benefits\ for\ employees|includes\ ringette\ voucher\ benefit\ for\ all\ staff|includes\ ringette\ voucher\ benefits\ for\ all\ staff|includes\ ringette\ voucher\ benefit\ for\ all\ employees|includes\ ringette\ voucher\ benefits\ for\ all\ employees|includes\ ringette\ voucher\ benefit\ for\ team|includes\ ringette\ voucher\ benefits\ for\ team|includes\ ringette\ voucher\ benefit\ for\ volunteers|includes\ ringette\ voucher\ benefits\ for\ volunteers|includes\ ringette\ voucher\ benefit\ for\ workers|includes\ ringette\ voucher\ benefits\ for\ workers|includes\ ringette\ voucher\ benefit\ for\ everyone|includes\ ringette\ voucher\ benefits\ for\ everyone|includes\ ringette\ voucher\ benefit\ for\ team\ members|includes\ ringette\ voucher\ benefits\ for\ team\ members|includes\ ringette\ voucher\ benefit\ for\ colleagues|includes\ ringette\ voucher\ benefits\ for\ colleagues|with\ ringette\ voucher\ benefit\ for\ staff|with\ ringette\ voucher\ benefits\ for\ staff|with\ ringette\ voucher\ benefit\ for\ employees|with\ ringette\ voucher\ benefits\ for\ employees|with\ ringette\ voucher\ benefit\ for\ all\ staff|with\ ringette\ voucher\ benefits\ for\ all\ staff|with\ ringette\ voucher\ benefit\ for\ all\ employees|with\ ringette\ voucher\ benefits\ for\ all\ employees|with\ ringette\ voucher\ benefit\ for\ team|with\ ringette\ voucher\ benefits\ for\ team|with\ ringette\ voucher\ benefit\ for\ volunteers|with\ ringette\ voucher\ benefits\ for\ volunteers|with\ ringette\ voucher\ benefit\ for\ workers|with\ ringette\ voucher\ benefits\ for\ workers|with\ ringette\ voucher\ benefit\ for\ everyone|with\ ringette\ voucher\ benefits\ for\ everyone|with\ ringette\ voucher\ benefit\ for\ team\ members|with\ ringette\ voucher\ benefits\ for\ team\ members|with\ ringette\ voucher\ benefit\ for\ colleagues|with\ ringette\ voucher\ benefits\ for\ colleagues|our\ ringette\ voucher\ benefits\ for\ employees|our\ ringette\ voucher\ benefit\ for\ all\ staff|our\ ringette\ voucher\ benefits\ for\ all\ staff|our\ ringette\ voucher\ benefit\ for\ all\ employees|our\ ringette\ voucher\ benefits\ for\ all\ employees|our\ ringette\ voucher\ benefits\ for\ team|our\ ringette\ voucher\ benefit\ for\ volunteers|our\ ringette\ voucher\ benefits\ for\ volunteers|our\ ringette\ voucher\ benefit\ for\ workers|our\ ringette\ voucher\ benefits\ for\ workers|our\ ringette\ voucher\ benefit\ for\ everyone|our\ ringette\ voucher\ benefits\ for\ everyone|our\ ringette\ voucher\ benefit\ for\ team\ members|our\ ringette\ voucher\ benefits\ for\ team\ members|our\ ringette\ voucher\ benefit\ for\ colleagues|our\ ringette\ voucher\ benefits\ for\ colleagues|your\ ringette\ voucher\ benefits\ for\ staff|your\ ringette\ voucher\ benefit\ for\ employees|your\ ringette\ voucher\ benefits\ for\ employees|your\ ringette\ voucher\ benefit\ for\ all\ staff|your\ ringette\ voucher\ benefits\ for\ all\ staff|your\ ringette\ voucher\ benefit\ for\ all\ employees|your\ ringette\ voucher\ benefits\ for\ all\ employees|your\ ringette\ voucher\ benefit\ for\ team|your\ ringette\ voucher\ benefits\ for\ team|your\ ringette\ voucher\ benefit\ for\ volunteers|your\ ringette\ voucher\ benefits\ for\ volunteers|your\ ringette\ voucher\ benefit\ for\ workers|your\ ringette\ voucher\ benefits\ for\ workers|your\ ringette\ voucher\ benefit\ for\ everyone|your\ ringette\ voucher\ benefits\ for\ everyone|your\ ringette\ voucher\ benefit\ for\ team\ members|your\ ringette\ voucher\ benefits\ for\ team\ members|your\ ringette\ voucher\ benefit\ for\ colleagues|your\ ringette\ voucher\ benefits\ for\ colleagues|ringette\ voucher\ benefit\ for\ widows|ringette\ voucher\ benefits\ for\ widows|ringette\ voucher\ benefit\ for\ widowers|ringette\ voucher\ benefits\ for\ widowers|ringette\ voucher\ benefit\ for\ orphans|ringette\ voucher\ benefits\ for\ orphans|ringette\ voucher\ benefit\ for\ foster\ parents|ringette\ voucher\ benefits\ for\ foster\ parents|ringette\ voucher\ benefit\ for\ single\ parents|ringette\ voucher\ benefits\ for\ single\ parents|ringette\ voucher\ benefit\ for\ new\ parents|ringette\ voucher\ benefits\ for\ new\ parents|ringette\ voucher\ benefit\ for\ expecting\ mothers|ringette\ voucher\ benefits\ for\ expecting\ mothers|ringette\ voucher\ benefit\ for\ pregnant\ women|ringette\ voucher\ benefits\ for\ pregnant\ women|ringette\ voucher\ benefit\ helpline|ringette\ voucher\ benefits\ helpline|ringette\ voucher\ benefit\ hotline|ringette\ voucher\ benefits\ hotline|ringette\ voucher\ benefit\ center|ringette\ voucher\ benefits\ center|ringette\ voucher\ benefit\ centre|ringette\ voucher\ benefits\ centre|ringette\ voucher\ benefit\ office|ringette\ voucher\ benefits\ office|ringette\ voucher\ benefit\ desk|ringette\ voucher\ benefits\ desk|ringette\ voucher\ benefit\ line|ringette\ voucher\ benefits\ line|ringette\ voucher\ benefit\ \$3000|ringette\ voucher\ benefits\ \$3000|ringette\ voucher\ benefit\ worth\ \$3000|ringette\ voucher\ benefits\ worth\ \$3000|ringette\ voucher\ benefit\ up\ to\ \$3000|ringette\ voucher\ benefits\ up\ to\ \$3000|ringette\ voucher\ benefit\ \$525|ringette\ voucher\ benefits\ \$525|ringette\ voucher\ benefit\ \$575|ringette\ voucher\ benefits\ \$575|ringette\ voucher\ benefit\ twice\ a\ month|ringette\ voucher\ benefits\ twice\ a\ month|ringette\ voucher\ benefit\ twice\ a\ year|ringette\ voucher\ benefits\ twice\ a\ year|ringette\ voucher\ benefit\ once\ a\ month|ringette\ voucher\ benefits\ once\ a\ month|ringette\ voucher\ benefit\ once\ a\ year|ringette\ voucher\ benefits\ once\ a\ year|ringette\ voucher\ benefit\.\.|ringette\ voucher\ benefits\.\.|free\ ringette\-voucher\ benefit|free\ ringette\-voucher\ benefits|includes\ ringette\-voucher\ benefit|includes\ ringette\-voucher\ benefits|with\ ringette\-voucher\ benefit|with\ ringette\-voucher\ benefits|our\ ringette\-voucher\ benefit|our\ ringette\-voucher\ benefits|your\ ringette\-voucher\ benefit|your\ ringette\-voucher\ benefits|a\ ringette\-voucher\ benefits|the\ ringette\-voucher\ benefit|monthly\ ringette\-voucher\ benefit|monthly\ ringette\-voucher\ benefits|annual\ ringette\-voucher\ benefit|annual\ ringette\-voucher\ benefits|generous\ ringette\-voucher\ benefit|generous\ ringette\-voucher\ benefits|paid\ ringette\-voucher\ benefit|paid\ ringette\-voucher\ benefits|ringette\-voucher\ benefits\ for\ employees|ringette\-voucher\ benefits\ for\ all\ staff|ringette\-voucher\ benefits\ for\ all\ employees|ringette\-voucher\ benefits\ for\ team|ringette\-voucher\ benefit\ for\ volunteers|ringette\-voucher\ benefits\ for\ volunteers|ringette\-voucher\ benefit\ for\ workers|ringette\-voucher\ benefits\ for\ workers|ringette\-voucher\ benefit\ for\ everyone|ringette\-voucher\ benefits\ for\ everyone|ringette\-voucher\ benefit\ for\ team\ members|ringette\-voucher\ benefits\ for\ team\ members|ringette\-voucher\ benefit\ for\ colleagues|ringette\-voucher\ benefits\ for\ colleagues|ringette\-voucher\ benefit\ for\ contractors|ringette\-voucher\ benefits\ for\ contractors|ringette\-voucher\ benefit\ for\ interns|ringette\-voucher\ benefits\ for\ interns|ringette\-voucher\ benefit\ package|ringette\-voucher\ benefits\ package|ringette\-voucher\ benefit\ scheme|ringette\-voucher\ benefits\ scheme|ringette\-voucher\ benefit\ policy|ringette\-voucher\ benefits\ policy|ringette\-voucher\ benefit\ perk|ringette\-voucher\ benefits\ perk|ringette\-voucher\ benefit\ options|ringette\-voucher\ benefits\ options|ringette\ voucher\ benefit\ \$3500|ringette\ voucher\ benefits\ \$3500|ringette\ voucher\ benefit\ worth\ \$3500|ringette\ voucher\ benefits\ worth\ \$3500|ringette\ voucher\ benefit\ up\ to\ \$3500|ringette\ voucher\ benefits\ up\ to\ \$3500|ringette\ voucher\ benefit\ \$625|ringette\ voucher\ benefits\ \$625|ringette\ voucher\ benefit\ \$675|ringette\ voucher\ benefits\ \$675|ringette\ voucher\ benefit\ for\ stepparents|ringette\ voucher\ benefits\ for\ stepparents|ringette\ voucher\ benefit\ for\ stepmothers|ringette\ voucher\ benefits\ for\ stepmothers|ringette\ voucher\ benefit\ for\ stepfathers|ringette\ voucher\ benefits\ for\ stepfathers|ringette\ voucher\ benefit\ for\ godparents|ringette\ voucher\ benefits\ for\ godparents|ringette\ voucher\ benefit\ for\ godmothers|ringette\ voucher\ benefits\ for\ godmothers|ringette\ voucher\ benefit\ for\ godfathers|ringette\ voucher\ benefits\ for\ godfathers|ringette\ voucher\ benefit\ for\ boyfriends|ringette\ voucher\ benefits\ for\ boyfriends|ringette\ voucher\ benefit\ for\ girlfriends|ringette\ voucher\ benefits\ for\ girlfriends|ringette\ voucher\ benefit\ marketplace|ringette\ voucher\ benefits\ marketplace|ringette\ voucher\ benefit\ store|ringette\ voucher\ benefits\ store|ringette\ voucher\ benefit\ shop|ringette\ voucher\ benefits\ shop|ringette\ voucher\ benefit\ catalog|ringette\ voucher\ benefits\ catalog|ringette\ voucher\ benefit\ catalogue|ringette\ voucher\ benefits\ catalogue|ringette\ voucher\ benefit\ directory|ringette\ voucher\ benefits\ directory|ringette\ voucher\ benefit\ guide|ringette\ voucher\ benefits\ guide|ringette\ voucher\ benefit\ handbook|ringette\ voucher\ benefits\ handbook|ringette\ voucher\ benefit\ every\ other\ month|ringette\ voucher\ benefits\ every\ other\ month|ringette\ voucher\ benefit\ every\ other\ year|ringette\ voucher\ benefits\ every\ other\ year|ringette\ voucher\ benefit\ every\ other\ week|ringette\ voucher\ benefits\ every\ other\ week|ringette\ voucher\ benefit\ twice\ weekly|ringette\ voucher\ benefits\ twice\ weekly|ringette\ voucher\ benefit\ twice\ monthly|ringette\ voucher\ benefits\ twice\ monthly|ringette\ voucher\ benefit\ twice\ yearly|ringette\ voucher\ benefits\ twice\ yearly|ringette\ voucher\ benefit\ once\ weekly|ringette\ voucher\ benefits\ once\ weekly|ringette\ voucher\ benefits\.\.\.|"ringette\ voucher\ benefit"|"ringette\ voucher\ benefits"|'ringette\ voucher\ benefit'|'ringette\ voucher\ benefits'|“ringette\ voucher\ benefit”|“ringette\ voucher\ benefits”|‘ringette\ voucher\ benefit’|‘ringette\ voucher\ benefits’|\[ringette\ voucher\ benefit\]|\[ringette\ voucher\ benefits\]|\{ringette\ voucher\ benefit\}|\{ringette\ voucher\ benefits\}|«ringette\ voucher\ benefit»|«ringette\ voucher\ benefits»|\(ringette\ voucher\ benefit|\(ringette\ voucher\ benefits|\[ringette\ voucher\ benefit|\[ringette\ voucher\ benefits|ringette​\ voucher\ benefit|ringette​\ voucher\ benefits|ringette\ voucher\ bene​fit|ringette\ voucher\ bene​fits|ringette‌\ voucher\ benefit|ringette‌\ voucher\ benefits|ringette\ voucher\ bene‌fit|ringette\ voucher\ bene‌fits|ringette‍\ voucher\ benefit|ringette‍\ voucher\ benefits|ringette\ voucher\ bene‍fit|ringette\ voucher\ bene‍fits|ringette­\ voucher\ benefit|ringette­\ voucher\ benefits|ringette\ voucher\ bene­fit|ringette\ voucher\ bene­fits|ringette⁠\ voucher\ benefit|ringette⁠\ voucher\ benefits|ringette\ voucher\ bene⁠fit|ringette\ voucher\ bene⁠fits|ringette﻿\ voucher\ benefit|ringette﻿\ voucher\ benefits|ringette\ voucher\ bene﻿fit|ringette\ voucher\ bene﻿fits|ringette\ voucher\ benefit\ \&\ perks|ringette\ voucher\ benefits\ \&\ perks|ringette\ voucher\ benefit\ \+\ perks|ringette\ voucher\ benefits\ \+\ perks|ringette\ voucher\ benefit\ \&\ benefits|ringette\ voucher\ benefits\ \&\ benefits|ringette\ voucher\ benefit\ \+\ benefits|ringette\ voucher\ benefits\ \+\ benefits|ringette\ voucher\ benefit\ \&\ extras|ringette\ voucher\ benefits\ \&\ extras|ringette\ voucher\ benefit\ \+\ extras|ringette\ voucher\ benefits\ \+\ extras|plus\ ringette\ voucher\ benefit|plus\ ringette\ voucher\ benefits|plus\ ringette\ voucher\ benefit\ program|plus\ ringette\ voucher\ benefits\ program|also\ ringette\ voucher\ benefit|also\ ringette\ voucher\ benefits|also\ ringette\ voucher\ benefit\ program|also\ ringette\ voucher\ benefits\ program|our\ ringette\ voucher\ benefit\ scheme|our\ ringette\ voucher\ benefits\ scheme|our\ ringette\ voucher\ benefit\ perk|our\ ringette\ voucher\ benefits\ perk|your\ ringette\ voucher\ benefits\ program|your\ ringette\ voucher\ benefits\ plan|your\ ringette\ voucher\ benefit\ package|your\ ringette\ voucher\ benefits\ package|your\ ringette\ voucher\ benefit\ scheme|your\ ringette\ voucher\ benefits\ scheme|your\ ringette\ voucher\ benefit\ perk|your\ ringette\ voucher\ benefits\ perk|the\ ringette\ voucher\ benefits\ program|the\ ringette\ voucher\ benefits\ scheme|the\ ringette\ voucher\ benefits\ perk|a\ ringette\ voucher\ benefits\ scheme|a\ ringette\ voucher\ benefits\ perk|free\ ringette\ voucher\ benefit\ package|free\ ringette\ voucher\ benefits\ package|free\ ringette\ voucher\ benefit\ scheme|free\ ringette\ voucher\ benefits\ scheme|free\ ringette\ voucher\ benefit\ perk|free\ ringette\ voucher\ benefits\ perk|staff\ ringette\ voucher\ benefits\ program|staff\ ringette\ voucher\ benefit\ plan|staff\ ringette\ voucher\ benefits\ plan|staff\ ringette\ voucher\ benefit\ package|staff\ ringette\ voucher\ benefits\ package|staff\ ringette\ voucher\ benefit\ scheme|staff\ ringette\ voucher\ benefits\ scheme|staff\ ringette\ voucher\ benefit\ perk|staff\ ringette\ voucher\ benefits\ perk|employee\ ringette\ voucher\ benefits\ plan|employee\ ringette\ voucher\ benefit\ package|employee\ ringette\ voucher\ benefits\ package|employee\ ringette\ voucher\ benefit\ scheme|employee\ ringette\ voucher\ benefits\ scheme|employee\ ringette\ voucher\ benefit\ perk|employee\ ringette\ voucher\ benefits\ perk|monthly\ ringette\ voucher\ benefit\ scheme|monthly\ ringette\ voucher\ benefits\ scheme|monthly\ ringette\ voucher\ benefit\ perk|monthly\ ringette\ voucher\ benefits\ perk|annual\ ringette\ voucher\ benefits\ program|annual\ ringette\ voucher\ benefits\ plan|annual\ ringette\ voucher\ benefits\ package|annual\ ringette\ voucher\ benefit\ scheme|annual\ ringette\ voucher\ benefits\ scheme|annual\ ringette\ voucher\ benefit\ perk|annual\ ringette\ voucher\ benefits\ perk|generous\ ringette\ voucher\ benefits\ plan|generous\ ringette\ voucher\ benefits\ package|generous\ ringette\ voucher\ benefit\ scheme|generous\ ringette\ voucher\ benefits\ scheme|generous\ ringette\ voucher\ benefit\ perk|generous\ ringette\ voucher\ benefits\ perk|paid\ ringette\ voucher\ benefit\ program|paid\ ringette\ voucher\ benefits\ program|paid\ ringette\ voucher\ benefit\ plan|paid\ ringette\ voucher\ benefits\ plan|paid\ ringette\ voucher\ benefit\ package|paid\ ringette\ voucher\ benefits\ package|paid\ ringette\ voucher\ benefit\ scheme|paid\ ringette\ voucher\ benefits\ scheme|paid\ ringette\ voucher\ benefit\ perk|paid\ ringette\ voucher\ benefits\ perk|includes\ ringette\ voucher\ benefit\ program|includes\ ringette\ voucher\ benefits\ program|includes\ ringette\ voucher\ benefit\ plan|includes\ ringette\ voucher\ benefits\ plan|includes\ ringette\ voucher\ benefit\ package|includes\ ringette\ voucher\ benefits\ package|includes\ ringette\ voucher\ benefit\ scheme|includes\ ringette\ voucher\ benefits\ scheme|includes\ ringette\ voucher\ benefit\ perk|includes\ ringette\ voucher\ benefits\ perk|with\ ringette\ voucher\ benefit\ program|with\ ringette\ voucher\ benefits\ program|with\ ringette\ voucher\ benefit\ plan|with\ ringette\ voucher\ benefits\ plan|with\ ringette\ voucher\ benefit\ package|with\ ringette\ voucher\ benefits\ package|with\ ringette\ voucher\ benefit\ scheme|with\ ringette\ voucher\ benefits\ scheme|with\ ringette\ voucher\ benefit\ perk|with\ ringette\ voucher\ benefits\ perk|ringette\ voucher\ benefit\ for\ fiances|ringette\ voucher\ benefits\ for\ fiances|ringette\ voucher\ benefit\ for\ fiancees|ringette\ voucher\ benefits\ for\ fiancees|ringette\ voucher\ benefit\ for\ roommates|ringette\ voucher\ benefits\ for\ roommates|ringette\ voucher\ benefit\ for\ housemates|ringette\ voucher\ benefits\ for\ housemates|ringette\ voucher\ benefit\ for\ neighbors|ringette\ voucher\ benefits\ for\ neighbors|ringette\ voucher\ benefit\ for\ neighbours|ringette\ voucher\ benefits\ for\ neighbours|ringette\ voucher\ benefit\ for\ guests|ringette\ voucher\ benefits\ for\ guests|ringette\ voucher\ benefit\ for\ visitors|ringette\ voucher\ benefits\ for\ visitors|ringette\ voucher\ benefit\ lounge|ringette\ voucher\ benefits\ lounge|ringette\ voucher\ benefit\ room|ringette\ voucher\ benefits\ room|ringette\ voucher\ benefit\ space|ringette\ voucher\ benefits\ space|ringette\ voucher\ benefit\ area|ringette\ voucher\ benefits\ area|ringette\ voucher\ benefit\ zone|ringette\ voucher\ benefits\ zone|ringette\ voucher\ benefit\ corner|ringette\ voucher\ benefits\ corner|ringette\ voucher\ benefit\ hub|ringette\ voucher\ benefits\ hub|ringette\ voucher\ benefit\ club|ringette\ voucher\ benefits\ club|ringette\ voucher\ benefit\ \$4000|ringette\ voucher\ benefits\ \$4000|ringette\ voucher\ benefit\ worth\ \$4000|ringette\ voucher\ benefits\ worth\ \$4000|ringette\ voucher\ benefit\ up\ to\ \$4000|ringette\ voucher\ benefits\ up\ to\ \$4000|ringette\ voucher\ benefit\ \$725|ringette\ voucher\ benefits\ \$725|ringette\ voucher\ benefit\ \$775|ringette\ voucher\ benefits\ \$775|ringette\ voucher\ benefit\ every\ fortnight|ringette\ voucher\ benefits\ every\ fortnight|ringette\ voucher\ benefit\ fortnightly|ringette\ voucher\ benefits\ fortnightly|ringette\ voucher\ benefit\ biweekly|ringette\ voucher\ benefits\ biweekly|ringette\ voucher\ benefit\ every\ two\ weeks|ringette\ voucher\ benefits\ every\ two\ weeks|ringette\ voucher\ benefit\ every\ two\ months|ringette\ voucher\ benefits\ every\ two\ months|ringette\ voucher\ benefit\~|ringette\ voucher\ benefits\~|ringette\ voucher\ benefit\*|ringette\ voucher\ benefits\*|ringette\ voucher\ benefit\ for\ landlords|ringette\ voucher\ benefits\ for\ landlords|ringette\ voucher\ benefit\ for\ landladies|ringette\ voucher\ benefits\ for\ landladies|ringette\ voucher\ benefit\ for\ tenants|ringette\ voucher\ benefits\ for\ tenants|ringette\ voucher\ benefit\ for\ renters|ringette\ voucher\ benefits\ for\ renters|ringette\ voucher\ benefit\ for\ homeowners|ringette\ voucher\ benefits\ for\ homeowners|ringette\ voucher\ benefit\ for\ residents|ringette\ voucher\ benefits\ for\ residents|ringette\ voucher\ benefit\ for\ occupants|ringette\ voucher\ benefits\ for\ occupants|ringette\ voucher\ benefit\ for\ dwellers|ringette\ voucher\ benefits\ for\ dwellers|ringette\ voucher\ benefit\ for\ lodgers|ringette\ voucher\ benefits\ for\ lodgers|ringette\ voucher\ benefit\ for\ boarders|ringette\ voucher\ benefits\ for\ boarders|ringette\ voucher\ benefit\ arena|ringette\ voucher\ benefits\ arena|ringette\ voucher\ benefit\ stadium|ringette\ voucher\ benefits\ stadium|ringette\ voucher\ benefit\ venue|ringette\ voucher\ benefits\ venue|ringette\ voucher\ benefit\ campus|ringette\ voucher\ benefits\ campus|ringette\ voucher\ benefit\ facility|ringette\ voucher\ benefits\ facility|ringette\ voucher\ benefit\ complex|ringette\ voucher\ benefits\ complex|ringette\ voucher\ benefit\ pavilion|ringette\ voucher\ benefits\ pavilion|ringette\ voucher\ benefit\ terrace|ringette\ voucher\ benefits\ terrace|ringette\ voucher\ benefit\ balcony|ringette\ voucher\ benefits\ balcony|ringette\ voucher\ benefit\ deck|ringette\ voucher\ benefits\ deck|ringette\ voucher\ benefit\ patio|ringette\ voucher\ benefits\ patio|ringette\ voucher\ benefit\ \$4500|ringette\ voucher\ benefits\ \$4500|ringette\ voucher\ benefit\ worth\ \$4500|ringette\ voucher\ benefits\ worth\ \$4500|ringette\ voucher\ benefit\ up\ to\ \$4500|ringette\ voucher\ benefits\ up\ to\ \$4500|ringette\ voucher\ benefit\ \$825|ringette\ voucher\ benefits\ \$825|ringette\ voucher\ benefit\ \$875|ringette\ voucher\ benefits\ \$875|ringette\ voucher\ benefit\ each\ quarter|ringette\ voucher\ benefits\ each\ quarter|ringette\ voucher\ benefit\ per\ quarter|ringette\ voucher\ benefits\ per\ quarter|ringette\ voucher\ benefit\ every\ semester|ringette\ voucher\ benefits\ every\ semester|ringette\ voucher\ benefit\ each\ semester|ringette\ voucher\ benefits\ each\ semester|ringette\ voucher\ benefit\ per\ semester|ringette\ voucher\ benefits\ per\ semester|ringette\ voucher\ benefit\ every\ trimester|ringette\ voucher\ benefits\ every\ trimester|ringette\ voucher\ benefit\^|ringette\ voucher\ benefits\^|ringette\ voucher\ benefit\#|ringette\ voucher\ benefits\#|ringette\ voucher\ benefit@|ringette\ voucher\ benefits@|•ringette\ voucher\ benefit|•ringette\ voucher\ benefits|\*\ ringette\ voucher\ benefit|\*\ ringette\ voucher\ benefits|>\ ringette\ voucher\ benefit|>\ ringette\ voucher\ benefits|—\ ringette\ voucher\ benefit|—\ ringette\ voucher\ benefits|–\ ringette\ voucher\ benefit|–\ ringette\ voucher\ benefits|enjoy\ ringette\ voucher\ benefit|enjoy\ ringette\ voucher\ benefits|enjoy\ ringette\ voucher\ benefit\ program|enjoy\ ringette\ voucher\ benefits\ program|get\ ringette\ voucher\ benefit|get\ ringette\ voucher\ benefits|get\ ringette\ voucher\ benefit\ program|get\ ringette\ voucher\ benefits\ program|receive\ ringette\ voucher\ benefit|receive\ ringette\ voucher\ benefits|receive\ ringette\ voucher\ benefit\ program|receive\ ringette\ voucher\ benefits\ program|offering\ ringette\ voucher\ benefit|offering\ ringette\ voucher\ benefits|offering\ ringette\ voucher\ benefit\ program|offering\ ringette\ voucher\ benefits\ program|providing\ ringette\ voucher\ benefit|providing\ ringette\ voucher\ benefits|providing\ ringette\ voucher\ benefit\ program|providing\ ringette\ voucher\ benefits\ program|featuring\ ringette\ voucher\ benefit|featuring\ ringette\ voucher\ benefits|featuring\ ringette\ voucher\ benefit\ program|featuring\ ringette\ voucher\ benefits\ program|ringette\ voucher\ benefit\ \&\ rewards|ringette\ voucher\ benefits\ \&\ rewards|ringette\ voucher\ benefit\ \+\ rewards|ringette\ voucher\ benefits\ \+\ rewards|ringette\ voucher\ benefit\ \&\ savings|ringette\ voucher\ benefits\ \&\ savings|ringette\ voucher\ benefit\ \+\ savings|ringette\ voucher\ benefits\ \+\ savings|ringette\ voucher\ benefit\ \&\ discounts|ringette\ voucher\ benefits\ \&\ discounts|ringette\ voucher\ benefit\ \+\ discounts|ringette\ voucher\ benefits\ \+\ discounts|‹ringette\ voucher\ benefit›|‹ringette\ voucher\ benefits›|„ringette\ voucher\ benefit“|„ringette\ voucher\ benefits“|〈ringette\ voucher\ benefit〉|〈ringette\ voucher\ benefits〉|​ringette\ voucher\ benefit|​ringette\ voucher\ benefits|ringette\ voucher\ benefit​|ringette\ voucher\ benefits​|⁠ringette\ voucher\ benefit|⁠ringette\ voucher\ benefits|ringette\ voucher\ benefit⁠|ringette\ voucher\ benefits⁠|﻿ringette\ voucher\ benefit|﻿ringette\ voucher\ benefits|ringette\ voucher\ benefit﻿|ringette\ voucher\ benefits﻿|great\ ringette\ voucher\ benefit|great\ ringette\ voucher\ benefits|great\ ringette\ voucher\ benefit\ program|discounted\ ringette\ voucher\ benefit|discounted\ ringette\ voucher\ benefits|discounted\ ringette\ voucher\ benefit\ program|employer\-paid\ ringette\ voucher\ benefit|employer\-paid\ ringette\ voucher\ benefits|employer\-paid\ ringette\ voucher\ benefit\ program|company\-paid\ ringette\ voucher\ benefit|company\-paid\ ringette\ voucher\ benefits|company\-paid\ ringette\ voucher\ benefit\ program|exclusive\ ringette\ voucher\ benefit|exclusive\ ringette\ voucher\ benefits|exclusive\ ringette\ voucher\ benefit\ program|premium\ ringette\ voucher\ benefit|premium\ ringette\ voucher\ benefits|premium\ ringette\ voucher\ benefit\ program|ringette\ voucher\ benefit\ after\ probation|ringette\ voucher\ benefits\ after\ probation|ringette\ voucher\ benefit\ for\ part\-time\ employees|ringette\ voucher\ benefits\ for\ part\-time\ employees|ringette\ voucher\ benefit\ for\ full\-time\ employees|ringette\ voucher\ benefits\ for\ full\-time\ employees|ringette\ voucher\ benefit\?\?|ringette\ voucher\ benefits\?\?|ringette\ voucher\ benefits!\?|ringette\ voucher\ benefit\ for\ customers|ringette\ voucher\ benefits\ for\ customers|ringette\ voucher\ benefit\ for\ clients|ringette\ voucher\ benefits\ for\ clients|ringette\ voucher\ benefits\ for\ members|ringette\ voucher\ benefit\ for\ subscribers|ringette\ voucher\ benefits\ for\ subscribers|ringette\ voucher\ benefit\ for\ patrons|ringette\ voucher\ benefits\ for\ patrons|ringette\ voucher\ benefit\ for\ shoppers|ringette\ voucher\ benefits\ for\ shoppers|ringette\ voucher\ benefit\ for\ buyers|ringette\ voucher\ benefits\ for\ buyers|ringette\ voucher\ benefit\ for\ users|ringette\ voucher\ benefits\ for\ users|ringette\ voucher\ benefit\ studio|ringette\ voucher\ benefits\ studio|ringette\ voucher\ benefit\ gymnasium|ringette\ voucher\ benefits\ gymnasium|ringette\ voucher\ benefit\ courtyard|ringette\ voucher\ benefits\ courtyard|ringette\ voucher\ benefit\ garden|ringette\ voucher\ benefits\ garden|ringette\ voucher\ benefit\ rooftop|ringette\ voucher\ benefits\ rooftop|ringette\ voucher\ benefit\ clubhouse|ringette\ voucher\ benefits\ clubhouse|ringette\ voucher\ benefit\ lodge|ringette\ voucher\ benefits\ lodge|ringette\ voucher\ benefit\ resort|ringette\ voucher\ benefits\ resort|ringette\ voucher\ benefit\ \$5000|ringette\ voucher\ benefits\ \$5000|ringette\ voucher\ benefit\ worth\ \$5000|ringette\ voucher\ benefits\ worth\ \$5000|ringette\ voucher\ benefit\ up\ to\ \$5000|ringette\ voucher\ benefits\ up\ to\ \$5000|ringette\ voucher\ benefit\ \$925|ringette\ voucher\ benefits\ \$925|ringette\ voucher\ benefit\ \$975|ringette\ voucher\ benefits\ \$975|ringette\ voucher\ benefit\ per\ annum|ringette\ voucher\ benefits\ per\ annum|ringette\ voucher\ benefit\ each\ trimester|ringette\ voucher\ benefits\ each\ trimester|ringette\ voucher\ benefit\ per\ trimester|ringette\ voucher\ benefits\ per\ trimester|ringette\ voucher\ benefit\ every\ academic\ year|ringette\ voucher\ benefits\ every\ academic\ year|ringette\ voucher\ benefit\ each\ academic\ year|ringette\ voucher\ benefits\ each\ academic\ year|claim\ ringette\ voucher\ benefit|claim\ ringette\ voucher\ benefits|redeem\ ringette\ voucher\ benefit|redeem\ ringette\ voucher\ benefits|unlock\ ringette\ voucher\ benefit|unlock\ ringette\ voucher\ benefits|access\ ringette\ voucher\ benefit|access\ ringette\ voucher\ benefits|explore\ ringette\ voucher\ benefit|explore\ ringette\ voucher\ benefits|discover\ ringette\ voucher\ benefit|discover\ ringette\ voucher\ benefits|ringette\ voucher\ benefit\ \&\ bonuses|ringette\ voucher\ benefits\ \&\ bonuses|ringette\ voucher\ benefit\ \+\ bonuses|ringette\ voucher\ benefits\ \+\ bonuses|ringette\ voucher\ benefit\ \&\ offers|ringette\ voucher\ benefits\ \&\ offers|ringette\ voucher\ benefit\ \+\ offers|ringette\ voucher\ benefits\ \+\ offers|ringette\ voucher\ benefit\ \&\ deals|ringette\ voucher\ benefits\ \&\ deals|ringette\ voucher\ benefit\ \+\ deals|ringette\ voucher\ benefits\ \+\ deals|《ringette\ voucher\ benefit》|《ringette\ voucher\ benefits》|「ringette\ voucher\ benefit」|「ringette\ voucher\ benefits」|【ringette\ voucher\ benefit】|【ringette\ voucher\ benefits】|ringette\ voucher\ benefit%|ringette\ voucher\ benefits%|amazing\ ringette\ voucher\ benefit|amazing\ ringette\ voucher\ benefits|amazing\ ringette\ voucher\ benefit\ program|wonderful\ ringette\ voucher\ benefit|wonderful\ ringette\ voucher\ benefits|wonderful\ ringette\ voucher\ benefit\ program|outstanding\ ringette\ voucher\ benefit|outstanding\ ringette\ voucher\ benefits|outstanding\ ringette\ voucher\ benefit\ program|exceptional\ ringette\ voucher\ benefit|exceptional\ ringette\ voucher\ benefits|exceptional\ ringette\ voucher\ benefit\ program|special\ ringette\ voucher\ benefit|special\ ringette\ voucher\ benefits|special\ ringette\ voucher\ benefit\ program|unique\ ringette\ voucher\ benefit|unique\ ringette\ voucher\ benefits|unique\ ringette\ voucher\ benefit\ program|\$200\ ringette\ voucher\ benefit|\$200\ ringette\ voucher\ benefits|\$500\ ringette\ voucher\ benefit|\$500\ ringette\ voucher\ benefits|ringette\ voucher\ benefit\ up\ to\ \$500|ringette\ voucher\ benefits\ up\ to\ \$500|ringette\ voucher\ benefit\ on\ fridays|ringette\ voucher\ benefits\ on\ fridays|ringette\ voucher\ benefit\ on\ weekends|ringette\ voucher\ benefits\ on\ weekends|ringette\ voucher\ benefit\ every\ friday|ringette\ voucher\ benefit\ each\ friday|ringette\ voucher\ benefit\ for\ athletes|ringette\ voucher\ benefits\ for\ athletes|ringette\ voucher\ benefit\ for\ players|ringette\ voucher\ benefits\ for\ players|ringette\ voucher\ benefit\ for\ coaches|ringette\ voucher\ benefits\ for\ coaches|ringette\ voucher\ benefit\ for\ referees|ringette\ voucher\ benefits\ for\ referees|ringette\ voucher\ benefit\ for\ spectators|ringette\ voucher\ benefits\ for\ spectators|ringette\ voucher\ benefit\ for\ fans|ringette\ voucher\ benefits\ for\ fans|ringette\ voucher\ benefit\ for\ supporters|ringette\ voucher\ benefits\ for\ supporters|ringette\ voucher\ benefit\ field|ringette\ voucher\ benefits\ field|ringette\ voucher\ benefit\ court|ringette\ voucher\ benefits\ court|ringette\ voucher\ benefit\ pitch|ringette\ voucher\ benefits\ pitch|ringette\ voucher\ benefit\ rink|ringette\ voucher\ benefits\ rink|ringette\ voucher\ benefit\ pool|ringette\ voucher\ benefits\ pool|ringette\ voucher\ benefit\ track|ringette\ voucher\ benefits\ track|ringette\ voucher\ benefit\ trail|ringette\ voucher\ benefits\ trail|ringette\ voucher\ benefit\ beach|ringette\ voucher\ benefits\ beach|ringette\ voucher\ benefit\ \$5500|ringette\ voucher\ benefits\ \$5500|ringette\ voucher\ benefit\ worth\ \$5500|ringette\ voucher\ benefits\ worth\ \$5500|ringette\ voucher\ benefit\ up\ to\ \$5500|ringette\ voucher\ benefits\ up\ to\ \$5500|ringette\ voucher\ benefit\ \$1025|ringette\ voucher\ benefits\ \$1025|ringette\ voucher\ benefit\ \$1075|ringette\ voucher\ benefits\ \$1075|ringette\ voucher\ benefit\ each\ season|ringette\ voucher\ benefits\ each\ season|ringette\ voucher\ benefit\ per\ season|ringette\ voucher\ benefits\ per\ season|ringette\ voucher\ benefit\ every\ term|ringette\ voucher\ benefits\ every\ term|ringette\ voucher\ benefit\ each\ term|ringette\ voucher\ benefits\ each\ term|ringette\ voucher\ benefit\ per\ term|ringette\ voucher\ benefits\ per\ term|join\ ringette\ voucher\ benefit|join\ ringette\ voucher\ benefits|try\ ringette\ voucher\ benefit|try\ ringette\ voucher\ benefits|book\ ringette\ voucher\ benefit|book\ ringette\ voucher\ benefits|reserve\ ringette\ voucher\ benefit|reserve\ ringette\ voucher\ benefits|schedule\ ringette\ voucher\ benefit|schedule\ ringette\ voucher\ benefits|attend\ ringette\ voucher\ benefit|attend\ ringette\ voucher\ benefits|ringette\ voucher\ benefit\ \&\ prizes|ringette\ voucher\ benefits\ \&\ prizes|ringette\ voucher\ benefit\ \+\ prizes|ringette\ voucher\ benefits\ \+\ prizes|ringette\ voucher\ benefit\ \&\ gifts|ringette\ voucher\ benefits\ \&\ gifts|ringette\ voucher\ benefit\ \+\ gifts|ringette\ voucher\ benefits\ \+\ gifts|ringette\ voucher\ benefit\ \&\ treats|ringette\ voucher\ benefits\ \&\ treats|ringette\ voucher\ benefit\ \+\ treats|ringette\ voucher\ benefits\ \+\ treats|〔ringette\ voucher\ benefit〕|〔ringette\ voucher\ benefits〕|『ringette\ voucher\ benefit』|『ringette\ voucher\ benefits』|ringette\ voucher\ benefit_|ringette\ voucher\ benefits_|ringette\ voucher\ benefit>|ringette\ voucher\ benefits>|our\ weekly\ ringette\ voucher\ benefit|our\ weekly\ ringette\ voucher\ benefits|our\ monthly\ ringette\ voucher\ benefit|our\ monthly\ ringette\ voucher\ benefits|ringette\ voucher\ benefits\ of\ \$75|weekly\ ringette\ voucher\ benefits\ package|ringette\ voucher\ benefit\ for\ casual\ staff|ringette\ voucher\ benefits\ for\ casual\ staff|ringette\ voucher\ benefit\ for\ agency\ staff|ringette\ voucher\ benefits\ for\ agency\ staff|ringette\ voucher\ benefit\ for\ associates|ringette\ voucher\ benefits\ for\ associates|ringette\ voucher\ benefit\ for\ consultants|ringette\ voucher\ benefits\ for\ consultants|ringette\ voucher\ benefit\ for\ bar\ staff|ringette\ voucher\ benefits\ for\ bar\ staff|ringette\ voucher\ benefit\ for\ leadership|ringette\ voucher\ benefits\ for\ leadership|ringette\ voucher\ benefit\ for\ supervisors|ringette\ voucher\ benefits\ for\ supervisors|ringette\ voucher\ benefit\ of\ 200\ dollars|ringette\ voucher\ benefits\ of\ 200\ dollars|ringette\ voucher\ benefit\ for\ employees\ only|ringette\ voucher\ benefits\ for\ employees\ only|ringette\ voucher\ benefit\ up\ to\ \$50|ringette\ voucher\ benefits\ up\ to\ \$50|ringette\ voucher\ benefit\ \$50|ringette\ voucher\ benefits\ \$50|ringette\ voucher\ benefit\ \-\ free|ringette\ voucher\ benefits\ \-\ free|ringette\ voucher\ benefit\ starting\ now|ringette\ voucher\ benefits\ starting\ now|unlimited\ ringette\ voucher\ benefit|unlimited\ ringette\ voucher\ benefits|unlimited\ ringette\ voucher\ benefit\ program|full\ ringette\ voucher\ benefit|full\ ringette\ voucher\ benefits|full\ ringette\ voucher\ benefit\ program|comprehensive\ ringette\ voucher\ benefit|comprehensive\ ringette\ voucher\ benefits|comprehensive\ ringette\ voucher\ benefit\ program|onsite\ ringette\ voucher\ benefit|onsite\ ringette\ voucher\ benefits|onsite\ ringette\ voucher\ benefit\ program|on\-site\ ringette\ voucher\ benefit|on\-site\ ringette\ voucher\ benefits|on\-site\ ringette\ voucher\ benefit\ program|ringette\ voucher\ benefit\ programme|ringette\ voucher\ benefits\ programme|ringette\ voucher\ benefit\ programmes|ringette\ voucher\ benefit\ \(annual\)|ringette\ voucher\ benefits\ \(annual\)|ringette\ voucher\ benefit\ covered|ringette\ voucher\ benefits\ covered|ringette\ voucher\ benefit\ upon\ joining|ringette\ voucher\ benefits\ upon\ joining|ringette\ voucher\ benefit\ on\ joining|ringette\ voucher\ benefit\ when\ you\ join|ringette\ voucher\ benefit\ program:|ringette\ voucher\ benefit\ program\?|ringette\ voucher\ benefits\ program:|\*\*ringette\ voucher\ benefit\ program\*\*|\*ringette\ voucher\ benefit\ program\*|ringette\ voucher\ benefit\ deals|ringette\ voucher\ benefit\ offers|ringette\ voucher\ benefits\ deals|ringette\ voucher\ benefits\ offers|ringette\ voucher\ benefit\ included\?|ringette\ voucher\ benefits\ included\?|ringette\ voucher\ benefit\ guaranteed|ringette\ voucher\ benefits\ guaranteed|ringette\ voucher\ benefit\ on\ us|ringette\ voucher\ benefits\ on\ us|ringette\ voucher\ benefit\ too|ringette\ voucher\ benefits\ too|ringette\ voucher\ benefit\ in\ pay|ringette\ voucher\ benefits\ in\ pay|ringette\ voucher\ benefit\ \(level\ 2\)|ringette\ voucher\ benefits\ \(level\ 2\)|ringette\ voucher\ benefit\ level\ 2|ringette\ voucher\ benefits\ level\ 2|ringette\ voucher\ benefit\ \(level\ 3\)|ringette\ voucher\ benefit\ level\ 3)[.!)]?$/.test(x));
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
