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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:naginata\ ticket\ benefit|naginata\ ticket\ benefit\ program|naginata\ ticket\ provided\ benefit|naginata\ ticket\ allowance\ benefit|naginata\ ticket\ stipend\ benefit|naginata\ ticket\ coverage\ benefit|naginata\ ticket\ perk\ benefit\ program|naginata\ ticket\ access\ benefit\ program|naginata\ ticket\ benefit\ provided|employee\ naginata\ ticket\ benefit|naginata\ ticket\ benefit\ program\ provided|naginata\ ticket\ benefits|naginata\ ticket\ benefit\ included|naginata\ ticket\ benefit\ package|includes\ naginata\ ticket\ benefit|free\ naginata\ ticket\ benefit|naginata\ ticket\ benefit\-program|naginata\-ticket\ benefit\-program|naginata\ ticket\ benefit\ plan|naginata\ ticket\ benefit\ offered|naginata\ ticket\ benefits\ program|naginata\ ticket\-benefit|naginata\-ticket\ benefit|naginata\-ticket\-benefit|naginata\ ticket\-benefit\ program|naginata\ ticket\ benefits\ package|employee\ naginata\ ticket\ benefits|naginata\ ticket\ benefits\ included|naginata\-ticket\ benefits|naginata\ ticket\ benefits\ plan|naginata\ ticket\ benefits\ offered|includes\ naginata\ ticket\ benefits|free\ naginata\ ticket\ benefits|a\ naginata\ ticket\ benefit|the\ naginata\ ticket\ benefit|\(naginata\ ticket\ benefit\)|naginata\ ticket\ benefit\?|naginata\ ticket\ benefit:|naginata–ticket\ benefit|a\ naginata\ ticket\ benefits|the\ naginata\ ticket\ benefits|free\ naginata\ ticket\ benefits\ program|includes\ naginata\ ticket\ benefit\ program|free\ naginata\ ticket\ benefit\ program|naginata\ ticket\ benefit\ available|naginata\ ticket\ benefits\ available|our\ naginata\ ticket\ benefit|with\ naginata\ ticket\ benefit|naginata\ ticket–benefit|naginata\ ticket\ benefit\ for\ employees|naginata\ ticket\ benefits\ for\ employees|naginata\ ticket\ benefit\ for\ staff|naginata\ ticket\ benefits\ for\ staff|naginata\ ticket\ benefit\ for\ all\ staff|naginata\ ticket\ benefits\ for\ all\ staff|naginata—ticket\ benefit|naginata\ ticket—benefit|naginata—ticket\ benefits|naginata\ ticket—benefits|naginata–ticket\ benefits|naginata\ ticket–benefits|naginata\ ticket\-benefits|naginata\-ticket\-benefits|naginata\ ticket\-benefits\ program|naginata\-ticket\ benefits\ program|naginata\ ticket\ benefit\ for\ all\ employees|naginata\ ticket\ benefits\ for\ all\ employees|naginata\-ticket\ benefit\ program|naginata\-ticket\ benefit\ plan|naginata\-ticket\ benefits\ plan|naginata\ ticket\ benefit\ programs|naginata\ ticket\ benefits\ programs|naginata\ ticket\ benefits\-program|naginata–ticket\ benefit\ program|naginata—ticket\ benefit\ program|a\ naginata\ ticket\ benefit\ program|the\ naginata\ ticket\ benefit\ program|a\ naginata\ ticket\ benefits\ program|naginata–ticket–benefit|naginata–ticket–benefits|naginata—ticket—benefit|naginata\ ticket\ benefit\ for\ team|naginata\ ticket\ benefits\ for\ team|naginata\ ticket\ benefit\ for\ the\ team|naginata\ ticket\ benefits\ for\ the\ team|including\ naginata\ ticket\ benefit|including\ naginata\ ticket\ benefits|includes\ a\ naginata\ ticket\ benefit|includes\ the\ naginata\ ticket\ benefit|including\ a\ naginata\ ticket\ benefit|including\ the\ naginata\ ticket\ benefit|your\ naginata\ ticket\ benefit|naginata\ ticket\ benefit\ packages|naginata\ ticket\ benefit\ plans|naginata\ ticket\ benefits\ packages|naginata\ ticket\ benefits\ plans|naginata\ ticket\ benefit\ for\ everyone|naginata\ ticket\ benefits\ for\ everyone|naginata\ ticket\ benefit\ for\ members|naginata\ ticket\ benefit\ for\ workers|naginata—ticket—benefits|naginata\ ticket\ benefit\ for\ team\ members|naginata\ ticket\ benefit\ for\ colleagues|naginata\ ticket\ benefits\ for\ colleagues|naginata\ ticket\ benefit\ for\ teammates|naginata\ ticket\ benefits\ for\ teammates|naginata\ ticket\ benefits\ for\ workers|naginata\ ticket\ benefit\ for\ all\ workers|naginata\ ticket\ benefit\ for\ personnel|naginata\ ticket\ benefits\ for\ personnel|naginata\ ticket\ benefits\ for\ all\ workers|naginata\ ticket\ benefits\ for\ all\ members|naginata\ ticket\ benefit\ for\ all\ members|naginata\ ticket\ benefit\ program\ for\ employees|naginata\ ticket\ benefits\ program\ for\ employees|naginata\ ticket\ benefit\ plan\ for\ staff|naginata\ ticket\ benefits\ plan\ for\ staff|naginata\ ticket\ benefit\ program\ for\ staff|naginata\ ticket\ benefit\ plan\ for\ employees|naginata\ ticket\ benefits\ program\ for\ staff|naginata\ ticket\ benefits\ plan\ for\ employees|naginata\ ticket\ benefit\ for\ our\ staff|naginata\ ticket\ benefits\ for\ our\ staff|naginata\ ticket\ benefit\ for\ our\ team|naginata\ ticket\ benefits\ for\ our\ team|naginata\ ticket\ benefit\ for\ our\ employees|employee\ naginata\ ticket\ benefit\ program|employee\ naginata\ ticket\ benefits\ program|employee\ naginata\ ticket\ benefit\ plan|employees\ naginata\ ticket\ benefit\ program|staff\ naginata\ ticket\ benefit\ program|monthly\ naginata\ ticket\ benefit|monthly\ naginata\ ticket\ benefits|monthly\ naginata\ ticket\ benefit\ program|monthly\ naginata\ ticket\ benefits\ program|monthly\ naginata\ ticket\ benefit\ plan|monthly\ naginata\ ticket\ benefits\ plan|free\ naginata\ ticket\ benefit\ plan|free\ naginata\ ticket\ benefits\ plan|naginata\ ticket\ benefit\ plan\ provided|naginata\ ticket\ benefits\ plan\ provided|naginata\ ticket\ benefit\ package\ provided|our\ naginata\ ticket\ benefits|naginata\-ticket\ benefit\ for\ staff|naginata\-ticket\ benefits\ for\ staff|naginata\-ticket\ benefit\ for\ employees|naginata\-ticket\ benefit\ for\ team|naginata\-ticket\ benefit\ for\ all\ employees|naginata\-ticket\ benefit\ for\ all\ staff|naginata\ ticket\ benefit\ for\ contractors|naginata\ ticket\ benefits\ for\ contractors|naginata\ ticket\ benefit\ scheme|naginata\ ticket\ benefits\ scheme|a\ naginata\-ticket\-benefit|a\ naginata\-ticket\ benefit|a\ naginata\ ticket\-benefit|the\ naginata\-ticket\-benefit|the\ naginata\-ticket\ benefits|the\ naginata\ ticket\-benefits|the\ naginata\-ticket\-benefits|naginata\-ticket\ benefits\ programs|naginata\-ticket\-benefits\ programs|naginata\ ticket\-benefits\ programs|annual\ naginata\ ticket\ benefit|annual\ naginata\ ticket\ benefits|annual\ naginata\ ticket\ benefit\ program|annual\ naginata\ ticket\ benefit\ plan|naginata\ ticket\ benefit\ for\ interns|naginata\ ticket\ benefits\ for\ interns|naginata\ ticket\ benefit\ program\ for\ interns|generous\ naginata\ ticket\ benefit|generous\ naginata\ ticket\ benefits|naginata\ ticket\ benefit\ for\ you|naginata\ ticket\ benefits\ for\ you|with\ a\ naginata\ ticket\ benefit|with\ a\ naginata\ ticket\ benefits|naginata\ ticket\ benefit\ program\ for\ team|naginata\ ticket\ benefits\ program\ for\ team|naginata\ ticket\ benefit\ plan\ for\ team|naginata\ ticket\ benefits\ plan\ for\ team|naginata\ ticket\ benefit\ program\ for\ the\ team|naginata\ ticket\ benefit\ plan\ for\ the\ team|naginata\ ticket\ benefit\ program\ for\ our\ team|naginata\ ticket\ benefit\ plan\ for\ our\ team|naginata\ ticket\ benefit\ package\ for\ team|naginata\ ticket\ benefits\ package\ for\ team|naginata\ ticket\ benefit\ programs\ for\ team|naginata\ ticket\ benefit\ plans\ for\ team|naginata\ ticket\ benefit\ for\ new\ hires|naginata\ ticket\ benefits\ for\ new\ hires|naginata\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ naginata\ ticket\ benefit|quarterly\ naginata\ ticket\ benefits|quarterly\ naginata\ ticket\ benefit\ program|quarterly\ naginata\ ticket\ benefit\ plan|naginata\ tickets\ benefit|naginata\ tickets\ benefits|naginata\ ticket\ benefit\ monthly|naginata\ ticket\ benefits\ monthly|wellness\ naginata\ ticket\ benefit|naginata\ ticket\ benefit\.\.\.|naginata\ ticket\ benefit\ program\ for\ all\ employees|naginata\ ticket\ benefit\ plan\ for\ all\ staff|naginata\ ticket\ benefit\ package\ for\ employees|naginata\ ticket\ benefit\ program\ for\ contractors|naginata\ ticket\ benefit\ scheme\ for\ employees|naginata\ ticket\ benefit\ for\ all\ team\ members|naginata\ ticket\ benefit\ available\ for\ employees|naginata\ ticket\ benefit\ included\ for\ staff|naginata\ ticket\ benefit\ stipend|naginata\ ticket\ benefit\ of\ \$100|naginata\ ticket\ benefits\ program\ for\ all\ employees|naginata\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ naginata\ ticket\ benefit|free\ monthly\ naginata\ ticket\ benefits|monthly\ free\ naginata\ ticket\ benefit|free\ weekly\ naginata\ ticket\ benefit|free\ annual\ naginata\ ticket\ benefit|free\ quarterly\ naginata\ ticket\ benefit|weekly\ naginata\ ticket\ benefit|weekly\ naginata\ ticket\ benefits|daily\ naginata\ ticket\ benefit|daily\ naginata\ ticket\ benefits|generous\ naginata\ ticket\ benefit\ program|generous\ naginata\ ticket\ benefits\ program|generous\ naginata\ ticket\ benefit\ plan|generous\ naginata\ ticket\ benefit\ package|monthly\ naginata\ ticket\ benefit\ package|monthly\ naginata\ ticket\ benefits\ package|annual\ naginata\ ticket\ benefit\ package|quarterly\ naginata\ ticket\ benefit\ package|weekly\ naginata\ ticket\ benefit\ package|monthly\ naginata\ ticket\ stipend\ benefit|naginata\ ticket\ benefit\ entitlement|naginata\ ticket\ benefits\ entitlement|naginata\ ticket\ benefit\ offer|naginata\ ticket\ benefits\ offer|naginata\ ticket\ benefit\ perk|naginata\ ticket\ benefits\ perk|naginata\ ticket\ benefit\ available\ for\ staff|naginata\ ticket\ benefit\ \(included\)|naginata\ ticket\ benefits\ \(included\)|free\ naginata\ ticket\ benefit\ for\ staff|free\ naginata\ ticket\ benefits\ for\ staff|free\ naginata\ ticket\ benefit\ for\ employees|free\ naginata\ ticket\ benefits\ for\ employees|free\ naginata\ ticket\ benefit\ for\ team|free\ naginata\ ticket\ benefit\ for\ all\ staff|free\ naginata\ ticket\ benefit\ for\ our\ staff|free\ naginata\ ticket\ benefit\ for\ our\ team|our\ naginata\ ticket\ benefit\ program|our\ naginata\ ticket\ benefits\ program|our\ naginata\ ticket\ benefit\ plan|our\ naginata\ ticket\ benefits\ plan|our\ naginata\ ticket\ benefit\ package|our\ naginata\ ticket\ benefits\ package|your\ naginata\ ticket\ benefit\ program|your\ naginata\ ticket\ benefit\ plan|naginata\ ticket\ benefit\ for\ remote\ staff|naginata\ ticket\ benefits\ for\ remote\ staff|naginata\ ticket\ benefit\ for\ remote\ employees|naginata\ ticket\ benefits\ for\ remote\ employees|naginata\ ticket\ benefit\ for\ remote\ team|naginata\ ticket\ benefit\ for\ remote\ workers|naginata\ ticket\ benefit\ for\ remote\ team\ members|remote\ naginata\ ticket\ benefit|remote\ naginata\ ticket\ benefits|remote\ naginata\ ticket\ benefit\ program|naginata\ ticket\ benefit\ for\ hybrid\ staff|naginata\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ naginata\ ticket\ benefit|naginata\ ticket\ benefit\ for\ on\-site\ staff|staff\ naginata\ ticket\ benefit|staff\ naginata\ ticket\ benefits|naginata\ ticket\ benefit\ schemes|naginata\ ticket\ benefits\ schemes|naginata\ ticket\ benefit\ of\ \$50|naginata\ ticket\ benefits\ of\ \$50|naginata\ ticket\ benefit\ of\ \$25|naginata\ ticket\ benefit\ of\ \$200|monthly\ free\ naginata\ ticket\ benefits|free\ monthly\ naginata\ ticket\ benefit\ program|with\ naginata\ ticket\ benefits|with\ the\ naginata\ ticket\ benefit|with\ the\ naginata\ ticket\ benefits|our\ naginata\ ticket\ benefit\ for\ staff|our\ naginata\ ticket\ benefits\ for\ staff|our\ naginata\ ticket\ benefit\ for\ employees|our\ naginata\ ticket\ benefit\ for\ team|your\ naginata\ ticket\ benefit\ for\ staff|naginata\ ticket\ benefits\ provided|naginata\ ticket\ benefit\ provided\ for\ staff|weekly\ naginata\ ticket\ benefit\ program|weekly\ naginata\ ticket\ benefits\ program|weekly\ naginata\ ticket\ benefit\ plan|daily\ naginata\ ticket\ benefit\ program|naginata\ ticket\ benefit\ for\ part\-timers|naginata\ ticket\ benefits\ for\ part\-timers|naginata\ ticket\ benefit\ for\ part\-time\ staff|naginata\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ naginata\ ticket\ benefit|complimentary\ naginata\ ticket\ benefits|naginata\ ticket\ benefit\ for\ vendors|naginata\ ticket\ benefits\ for\ vendors|naginata\ ticket\ benefit\ onsite|naginata\ ticket\ benefits\ onsite|naginata\ ticket\ benefit\ on\-site|naginata\ ticket\ benefit\ for\ seasonal\ staff|naginata\ ticket\ benefits\ for\ seasonal\ staff|naginata\ ticket\ benefit\ for\ temporary\ staff|naginata\ ticket\ benefits\ for\ temporary\ staff|naginata\ ticket\ benefit\ for\ contract\ staff|naginata\ ticket\ benefits\ for\ contract\ staff|naginata\ ticket\ benefits\ for\ on\-site\ staff|naginata\ ticket\ benefits\ for\ on\-site\ employees|naginata\ ticket\ benefits\ for\ hybrid\ staff|naginata\ ticket\ benefits\ for\ hybrid\ employees|naginata\ ticket\ benefit\ for\ hybrid\ team|naginata\ ticket\ benefits\ for\ hybrid\ team|naginata\ ticket\ benefits\ for\ remote\ workers|naginata\ ticket\ benefit\ for\ on\-site\ team|naginata\ ticket\ benefits\ for\ on\-site\ team|naginata\ ticket\ benefit\ for\ on\-site\ workers|naginata\ ticket\ benefits\ for\ on\-site\ workers|naginata\ ticket\ benefit\ included\ for\ everyone|naginata\ ticket\ benefits\ included\ for\ everyone|naginata\ ticket\ benefit\ \(free\)|naginata\ ticket\ benefits\ \(free\)|naginata\ ticket\ benefit\ for\ seasonal\ employees|naginata\ ticket\ benefit\ for\ temporary\ employees|seasonal\ naginata\ ticket\ benefit|temporary\ naginata\ ticket\ benefit|naginata\ ticket\ benefit\ for\ seasonal\ workers|naginata\ ticket\ benefits\ for\ seasonal\ workers|naginata\ ticket\ benefit\ for\ contract\ workers|naginata\ ticket\ benefits\ for\ contract\ workers|naginata\ ticket\ benefit\ for\ hybrid\ workers|naginata\ ticket\ benefits\ for\ hybrid\ workers|naginata\ ticket\ benefit\ options|naginata\ ticket\ benefits\ options|naginata\ ticket\ benefit\ option|naginata\ ticket\ benefit\ for\ volunteers|naginata\ ticket\ benefits\ for\ volunteers|naginata\ ticket\ benefits\?|naginata\ ticket\ benefits:|naginata\ ticket\ benefits\.|naginata\ ticket\ benefits!|naginata\ ticket\ benefits\)|naginata\ ticket\ benefit\ included\ for\ all|employees\ naginata\ ticket\ benefit|employees\ naginata\ ticket\ benefits|a\ naginata\ ticket\ benefit\ for\ employees|a\ naginata\ ticket\ benefit\ for\ staff|the\ naginata\ ticket\ benefit\ for\ employees|the\ naginata\ ticket\ benefit\ for\ staff|naginata\ ticket\ benefit\ for\ the\ whole\ team|naginata\ ticket\ benefits\ for\ the\ whole\ team|naginata\ ticket\ benefit\ for\ everybody|naginata\ ticket\ benefits\ for\ everybody|paid\ naginata\ ticket\ benefit|paid\ naginata\ ticket\ benefits|naginata\ ticket\ benefit\ reimbursement|naginata\ ticket\ benefits\ reimbursement|naginata\ ticket\ benefit\ for\ new\ staff|naginata\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ naginata\ ticket\ benefit|includes\ generous\ naginata\ ticket\ benefit|naginata\ ticket\ benefit\ for\ new\ employees|naginata\ ticket\ benefits\ for\ new\ employees|naginata\ ticket\ benefit\ for\ all|naginata\ ticket\ benefits\ for\ all|naginata\ ticket\ benefit\ for\ the\ staff|naginata\ ticket\ benefits\ for\ the\ staff|naginata\ ticket\ benefit\ for\ the\ employees|naginata\ ticket\ benefits\ for\ the\ employees|naginata\ ticket\ benefit\ for\ people|naginata\ ticket\ benefits\ for\ people|naginata\ ticket\ benefit\ for\ the\ office|naginata\ ticket\ benefits\ for\ the\ office|offers\ naginata\ ticket\ benefit|offers\ naginata\ ticket\ benefits|naginata\ ticket\ benefit\ at\ no\ cost|naginata\ ticket\ benefits\ at\ no\ cost|naginata\ ticket\ benefit\ annually|naginata\ ticket\ benefits\ annually|naginata\ ticket\ benefit\ yearly|naginata\ ticket\ benefits\ yearly|naginata\ ticket\ benefit\ for\ staff\ members|naginata\ ticket\ benefits\ for\ staff\ members|naginata\ ticket\ benefit\ of\ \$75|naginata\ ticket\ benefit\ of\ \$150|naginata\ ticket\ benefit\ of\ \$1000|yearly\ naginata\ ticket\ benefit|yearly\ naginata\ ticket\ benefits|we\ offer\ a\ naginata\ ticket\ benefit|we\ offer\ naginata\ ticket\ benefit|naginata\ ticket\ benefit\ applies|naginata\ ticket\ benefits\ apply|naginata\ ticket\ benefit\ eligibility|naginata\ ticket\ benefits\ eligibility|naginata\ ticket\ benefit\ for\ freelancers|naginata\ ticket\ benefits\ for\ freelancers|naginata\ ticket\ benefit\ for\ gig\ workers|naginata\ ticket\ benefit\ for\ shift\ workers|naginata\ ticket\ benefit\ for\ night\ staff|naginata\ ticket\ benefit\ for\ weekend\ staff|naginata\ ticket\ benefit\ for\ hourly\ staff|naginata\ ticket\ benefit\ for\ managers|naginata\ ticket\ benefit\ for\ directors|naginata\ ticket\ benefit\ for\ drivers|naginata\ ticket\ benefit\ for\ nurses|naginata\ ticket\ benefit\ for\ trainees|naginata\ ticket\ benefit\ for\ part\-time\ workers|naginata\ ticket\ benefits\ for\ part\-time\ workers|naginata\ ticket\ benefit\ for\ full\-time\ workers|naginata\ ticket\ benefits\ for\ full\-time\ workers|naginata\ ticket\ benefit\ for\ our\ contractors|naginata\ ticket\ benefits\ for\ our\ contractors|naginata\ ticket\ benefit\ of\ \$250|naginata\ ticket\ benefit\ of\ \$300|naginata\ ticket\ benefit\ worth\ \$100|naginata\ ticket\ benefit\ worth\ \$500|naginata\ ticket\ benefit\ up\ to\ \$100|naginata\ ticket\ benefits\ up\ to\ \$100|naginata\ ticket\ benefit\ \(monthly\)|naginata\ ticket\ benefits\ \(monthly\)|naginata\ ticket\ benefit\ \(remote\)|naginata\ ticket\ benefit\ \(for\ employees\)|naginata\ ticket\ benefit\ subsidy|naginata\ ticket\ benefit\ discount|naginata\ ticket\ benefit\ voucher|subsidized\ naginata\ ticket\ benefit|subsidized\ naginata\ ticket\ benefits|company\ naginata\ ticket\ benefit|company\ naginata\ ticket\ benefits|naginata\ ticket\ benefit\ –\ program|naginata\ ticket\ benefit\ –\ included|naginata\ ticket\ benefit!!|naginata\ ticket\ benefits!!|naginata\ ticket\ benefit!\?|naginata\ ticket\ benefit\ for\ students|naginata\ ticket\ benefits\ for\ students|naginata\ ticket\ benefit\ for\ learners|naginata\ ticket\ benefits\ for\ learners|naginata\ ticket\ benefit\ for\ pupils|naginata\ ticket\ benefit\ for\ teachers|naginata\ ticket\ benefit\ for\ parents|naginata\ ticket\ benefit\ for\ graduates|naginata\ ticket\ benefit\ for\ alumni|naginata\ ticket\ benefit\ for\ a\ student|student\ naginata\ ticket\ benefit|student\ naginata\ ticket\ benefits|naginata\ ticket\ benefit\ credit|naginata\ ticket\ benefits\ credit|naginata\ ticket\ benefit\ credits|naginata\ ticket\ benefit\ worth\ \$250|naginata\ ticket\ benefits\ worth\ \$250|naginata\ ticket\ benefit\ worth\ \$50|naginata\ ticket\ benefit\ worth\ \$200|naginata\ ticket\ benefit\ worth\ \$75|naginata\ ticket\ benefit\ worth\ \$150|naginata\ ticket\ benefit\ of\ \$500|naginata\ ticket\ benefits\ of\ \$500|naginata\ ticket\ benefit\ up\ to\ \$250|naginata\ ticket\ benefits\ up\ to\ \$250|naginata\ ticket\ benefit\ allowance|naginata\ ticket\ benefits\ allowance|naginata\ ticket\ benefit\ cashback|naginata\ ticket\ benefit\ rebate|naginata\ ticket\ benefit\ refund|naginata\ ticket\ benefit\-programs|naginata\ ticket\ benefits\-programs|naginata\ ticket\ benefit\-plans|naginata\ ticket\ benefit\-packages|naginata\ ticket\ benefit–program|naginata\ ticket\ benefit–programs|naginata\ ticket\ benefit–plan|naginata\ ticket\ benefit–plans|naginata\ ticket\ benefit–package|naginata\ ticket\ benefit–packages|naginata\ ticket\ benefits–program|naginata\ ticket\ benefits–programs|naginata\ ticket\ benefit—program|naginata\ ticket\ benefit—programs|naginata\ ticket\ benefit—plan|naginata\ ticket\ benefit—package|naginata\ ticket\ benefit\ \(staff\)|naginata\ ticket\ benefits\ \(staff\)|naginata\ ticket\ benefit\ \(employees\)|naginata\ ticket\ benefit\ \(team\)|naginata\ ticket\ benefit\ \(all\ staff\)|naginata\ ticket\ benefit\ \(everyone\)|naginata\ ticket\ benefit\ \(for\ staff\)|no\ naginata\ ticket\ benefit|no\ naginata\ ticket\ benefits|naginata\ ticket\ benefit\ policy|naginata\ ticket\ benefits\ policy|naginata\ ticket\ benefit\ policies|naginata\ ticket\ benefits–plan|naginata\ ticket\ benefits–plans|naginata\ ticket\ benefits–package|naginata\ ticket\ benefits–packages|naginata\ ticket\ benefits—program|naginata\ ticket\ benefits—programs|naginata\ ticket\ benefits—plan|naginata\ ticket\ benefits—plans|naginata\ ticket\ benefits—package|naginata\ ticket\ benefits—packages|naginata\ ticket\ benefit—plans|naginata\ ticket\ benefit—packages|naginata\ ticket\ benefit\-perk|naginata\ ticket\ benefit\-perks|naginata\ ticket\ benefits\-perk|naginata\ ticket\ benefit\-scheme|naginata\ ticket\ benefit\-schemes|naginata\ ticket\ benefit\-option|naginata\ ticket\ benefit\-options|naginata\ ticket\ benefit\-policy|naginata\ ticket\ benefit\-policies|naginata\ ticket\ benefit\-entitlement|naginata\ ticket\ benefit\-reimbursement|naginata\ ticket\ benefit\-stipend|naginata\ ticket\ benefit\-allowance|a\ naginata\ ticket\ benefit\ plan|a\ naginata\ ticket\ benefit\ plans|a\ naginata\ ticket\ benefit\ package|a\ naginata\ ticket\ benefit\ packages|a\ naginata\ ticket\ benefits\ plan|a\ naginata\ ticket\ benefits\ package|a\ naginata\ ticket\ benefit\ perk|a\ naginata\ ticket\ benefit\ scheme|a\ naginata\ ticket\ benefit\ policy|the\ naginata\ ticket\ benefit\ plan|the\ naginata\ ticket\ benefit\ package|the\ naginata\ ticket\ benefits\ plan|the\ naginata\ ticket\ benefits\ package|the\ naginata\ ticket\ benefit\ perk|the\ naginata\ ticket\ benefit\ scheme|naginata\ ticket\ benefit\ today|naginata\ ticket\ benefits\ today|naginata\ ticket\ benefit\ now|naginata\ ticket\ benefits\ now|naginata\ ticket\ benefit\ plan\ today|naginata\ ticket\ benefit\ program\ today|naginata\ ticket\ benefit\ of\ \$400|naginata\ ticket\ benefits\ of\ \$400|naginata\ ticket\ benefit\ worth\ \$400|naginata\ ticket\ benefits\ worth\ \$400|naginata\ ticket\ benefit\ up\ to\ \$400|naginata\ ticket\ benefits\ up\ to\ \$400|naginata\ ticket\ benefit\ of\ \$600|naginata\ ticket\ benefits\ of\ \$600|naginata\ ticket\ benefit\ worth\ \$600|naginata\ ticket\ benefits\ worth\ \$600|naginata\ ticket\ benefit\ up\ to\ \$600|naginata\ ticket\ benefits\ up\ to\ \$600|naginata\ ticket\ benefit\ of\ \$800|naginata\ ticket\ benefits\ of\ \$800|naginata\ ticket\ benefit\ worth\ \$800|naginata\ ticket\ benefits\ worth\ \$800|naginata\ ticket\ benefit\ up\ to\ \$800|naginata\ ticket\ benefits\ up\ to\ \$800|naginata\ ticket\ benefit\ for\ dads|naginata\ ticket\ benefits\ for\ dads|naginata\ ticket\ benefit\ for\ fathers|naginata\ ticket\ benefits\ for\ fathers|naginata\ ticket\ benefits\ for\ parents|naginata\ ticket\ benefit\ for\ crew|naginata\ ticket\ benefits\ for\ crew|naginata\ ticket\ benefit\ for\ aides|naginata\ ticket\ benefits\ for\ aides|naginata\ ticket\ benefit\ for\ temps|naginata\ ticket\ benefits\ for\ temps|naginata\ ticket\ benefit\ for\ helpers|naginata\ ticket\ benefits\ for\ helpers|naginata\ ticket\ benefit\ for\ apprentices|naginata\ ticket\ benefits\ for\ apprentices|naginata\ ticket\ benefit\ for\ applicants|naginata\ ticket\ benefits\ for\ applicants|naginata\ ticket\ benefit\ for\ candidates|naginata\ ticket\ benefits\ for\ candidates|naginata\ ticket\ benefit\ for\ executives|naginata\ ticket\ benefits\ for\ executives|naginata\ ticket\ benefit\ bonus|naginata\ ticket\ benefits\ bonus|naginata\ ticket\ benefit\ grant|naginata\ ticket\ benefits\ grant|naginata\ ticket\ benefit\ points|naginata\ ticket\ benefits\ points|naginata\ ticket\ benefit\ reward|naginata\ ticket\ benefits\ reward|naginata\ ticket\ benefit\ coverage|naginata\ ticket\ benefits\ coverage|naginata\ ticket\ benefit\ fund|naginata\ ticket\ benefits\ fund|naginata\ ticket\ benefit\ support|naginata\ ticket\ benefits\ support|additional\ naginata\ ticket\ benefit|additional\ naginata\ ticket\ benefits|extra\ naginata\ ticket\ benefit|extra\ naginata\ ticket\ benefits|naginata\ ticket\ benefit\ \$400|naginata\ ticket\ benefits\ \$400|naginata\ ticket\ benefit\ \$600|naginata\ ticket\ benefits\ \$600|naginata\ ticket\ benefit\ \$800|naginata\ ticket\ benefits\ \$800|naginata\ ticket\ benefit\ \$900|naginata\ ticket\ benefits\ \$900|naginata\ ticket\ benefit\ of\ \$900|naginata\ ticket\ benefits\ of\ \$900|naginata\ ticket\ benefit\ worth\ \$900|naginata\ ticket\ benefits\ worth\ \$900|naginata\ ticket\ benefit\ up\ to\ \$900|naginata\ ticket\ benefits\ up\ to\ \$900|naginata\ ticket\ benefit\ for\ moms|naginata\ ticket\ benefits\ for\ moms|naginata\ ticket\ benefit\ for\ mothers|naginata\ ticket\ benefits\ for\ mothers|naginata\ ticket\ benefit\ for\ kids|naginata\ ticket\ benefits\ for\ kids|naginata\ ticket\ benefit\ for\ children|naginata\ ticket\ benefits\ for\ children|naginata\ ticket\ benefit\ for\ seniors|naginata\ ticket\ benefits\ for\ seniors|naginata\ ticket\ benefit\ for\ retirees|naginata\ ticket\ benefits\ for\ retirees|naginata\ ticket\ benefit\ for\ veterans|naginata\ ticket\ benefits\ for\ veterans|naginata\ ticket\ benefit\ for\ spouses|naginata\ ticket\ benefits\ for\ spouses|naginata\ ticket\ benefit\ for\ partners|naginata\ ticket\ benefits\ for\ partners|naginata\ ticket\ benefit\ for\ families|naginata\ ticket\ benefits\ for\ families|naginata\ ticket\ benefit\ for\ dependents|naginata\ ticket\ benefits\ for\ dependents|naginata\ ticket\ benefit\ card|naginata\ ticket\ benefits\ card|naginata\ ticket\ benefit\ pass|naginata\ ticket\ benefits\ pass|naginata\ ticket\ benefit\ access|naginata\ ticket\ benefits\ access|naginata\ ticket\ benefit\ entry|naginata\ ticket\ benefits\ entry|naginata\ ticket\ benefit\ \$1000|naginata\ ticket\ benefits\ \$1000|naginata\ ticket\ benefit\ worth\ \$1000|naginata\ ticket\ benefits\ worth\ \$1000|naginata\ ticket\ benefit\ up\ to\ \$1000|naginata\ ticket\ benefits\ up\ to\ \$1000|naginata\ ticket\ benefit\ \$125|naginata\ ticket\ benefits\ \$125|naginata\ ticket\ benefit\ \$175|naginata\ ticket\ benefits\ \$175|naginata\ ticket\ benefit\ for\ grandparents|naginata\ ticket\ benefits\ for\ grandparents|naginata\ ticket\ benefit\ for\ toddlers|naginata\ ticket\ benefits\ for\ toddlers|naginata\ ticket\ benefit\ for\ infants|naginata\ ticket\ benefits\ for\ infants|naginata\ ticket\ benefit\ for\ babies|naginata\ ticket\ benefits\ for\ babies|naginata\ ticket\ benefit\ for\ teens|naginata\ ticket\ benefits\ for\ teens|naginata\ ticket\ benefit\ for\ teenagers|naginata\ ticket\ benefits\ for\ teenagers|naginata\ ticket\ benefit\ for\ adults|naginata\ ticket\ benefits\ for\ adults|naginata\ ticket\ benefit\ for\ women|naginata\ ticket\ benefits\ for\ women|naginata\ ticket\ benefit\ for\ men|naginata\ ticket\ benefits\ for\ men|naginata\ ticket\ benefit\ for\ girls|naginata\ ticket\ benefits\ for\ girls|naginata\ ticket\ benefit\ for\ boys|naginata\ ticket\ benefits\ for\ boys|naginata\ ticket\ benefit\ ticket|naginata\ ticket\ benefits\ ticket|naginata\ ticket\ benefits\ voucher|naginata\ ticket\ benefit\ membership|naginata\ ticket\ benefits\ membership|naginata\ ticket\ benefit\ subscription|naginata\ ticket\ benefits\ subscription|naginata\ ticket\ benefit\ \$1500|naginata\ ticket\ benefits\ \$1500|naginata\ ticket\ benefit\ worth\ \$1500|naginata\ ticket\ benefits\ worth\ \$1500|naginata\ ticket\ benefit\ up\ to\ \$1500|naginata\ ticket\ benefits\ up\ to\ \$1500|naginata\ ticket\ benefit\ \$225|naginata\ ticket\ benefits\ \$225|naginata\ ticket\ benefit\ \$275|naginata\ ticket\ benefits\ \$275|naginata\ ticket\ benefit\ is\ included|naginata\ ticket\ benefits\ are\ included|naginata\ ticket\ benefit\ is\ provided|naginata\ ticket\ benefits\ are\ provided|naginata\ ticket\ benefit\ \-\ included|naginata\ ticket\ benefits\ \-\ included|naginata\ ticket\ benefit\ \-\ provided|naginata\ ticket\ benefits\ \-\ provided|a\ monthly\ naginata\ ticket\ benefit|a\ monthly\ naginata\ ticket\ benefits|the\ monthly\ naginata\ ticket\ benefit|naginata\ ticket\ benefit\ per\ month|naginata\ ticket\ benefits\ per\ month|naginata\ ticket\ benefit\ per\ year|naginata\ ticket\ benefits\ per\ year|naginata\ ticket\ benefit\ \(worth\ \$100\)|naginata\ ticket\ benefits\ \(worth\ \$100\)|naginata\ ticket\ benefit\ \&\ more|naginata\ ticket\ benefits\ \&\ more|naginata\ ticket\ benefit\ from\ day\ one|naginata\ ticket\ benefits\ from\ day\ one|naginata\ ticket\ benefit\ for\ every\ employee|naginata\ ticket\ benefits\ for\ every\ employee|naginata\ ticket\ benefit\ for\ each\ employee|naginata\ ticket\ benefits\ for\ each\ employee|naginata\ ticket\ benefit\ for\ every\ worker|naginata\ ticket\ benefits\ for\ every\ worker|naginata\ ticket\ benefit\ for\ each\ worker|naginata\ ticket\ benefits\ for\ each\ worker|naginata\ ticket\ benefit\ for\ employee|naginata\ ticket\ benefits\ for\ employee|naginata\ ticket\ benefit\ for\ worker|naginata\ ticket\ benefits\ for\ worker|naginata\ ticket\ benefit\ for\ all\ the\ staff|naginata\ ticket\ benefits\ for\ all\ the\ staff|naginata\ ticket\ benefit\ for\ all\ the\ employees|naginata\ ticket\ benefits\ for\ all\ the\ employees|naginata\ ticket\ benefit\ perks|naginata\ ticket\ benefits\ perks|naginata\ ticket\ benefit\ weekly|naginata\ ticket\ benefits\ weekly|naginata\ ticket\ benefit\ \$700|naginata\ ticket\ benefits\ \$700|naginata\ ticket\ benefit\ \$500|naginata\ ticket\ benefits\ \$500|naginata\ ticket\ benefit\ worth\ \$950|naginata\ ticket\ benefits\ worth\ \$950|naginata\ ticket\ benefit\ worth\ \$700|naginata\ ticket\ benefits\ worth\ \$700|naginata\ ticket\ benefit\ up\ to\ \$700|naginata\ ticket\ benefits\ up\ to\ \$700|naginata\ ticket\ benefit\ for\ sons|naginata\ ticket\ benefits\ for\ sons|naginata\ ticket\ benefit\ for\ daughters|naginata\ ticket\ benefits\ for\ daughters|naginata\ ticket\ benefit\ for\ siblings|naginata\ ticket\ benefits\ for\ siblings|naginata\ ticket\ benefit\ for\ brothers|naginata\ ticket\ benefits\ for\ brothers|naginata\ ticket\ benefit\ for\ sisters|naginata\ ticket\ benefits\ for\ sisters|naginata\ ticket\ benefit\ for\ husbands|naginata\ ticket\ benefits\ for\ husbands|naginata\ ticket\ benefit\ for\ wives|naginata\ ticket\ benefits\ for\ wives|naginata\ ticket\ benefit\ for\ grandchildren|naginata\ ticket\ benefits\ for\ grandchildren|naginata\ ticket\ benefit\ for\ nieces|naginata\ ticket\ benefits\ for\ nieces|naginata\ ticket\ benefit\ for\ nephews|naginata\ ticket\ benefits\ for\ nephews|naginata\ ticket\ benefit\ for\ uncles|naginata\ ticket\ benefits\ for\ uncles|naginata\ ticket\ benefit\ for\ aunts|naginata\ ticket\ benefits\ for\ aunts|naginata\ ticket\ benefit\ for\ cousins|naginata\ ticket\ benefits\ for\ cousins|naginata\ ticket\ benefit\ wallet|naginata\ ticket\ benefits\ wallet|naginata\ ticket\ benefit\ gift|naginata\ ticket\ benefits\ gift|naginata\ ticket\ benefit\ coupon|naginata\ ticket\ benefits\ coupon|naginata\ ticket\ benefit\ deal|naginata\ ticket\ benefits\ deal|naginata\ ticket\ benefit\ credit\ card|naginata\ ticket\ benefits\ credit\ card|naginata\ ticket\ benefit\ gift\ card|naginata\ ticket\ benefits\ gift\ card|naginata\ ticket\ benefit\ \$2000|naginata\ ticket\ benefits\ \$2000|naginata\ ticket\ benefit\ worth\ \$2000|naginata\ ticket\ benefits\ worth\ \$2000|naginata\ ticket\ benefit\ up\ to\ \$2000|naginata\ ticket\ benefits\ up\ to\ \$2000|naginata\ ticket\ benefit\ \$325|naginata\ ticket\ benefits\ \$325|naginata\ ticket\ benefit\ \$375|naginata\ ticket\ benefits\ \$375|naginata\ ticket\ benefit…|naginata\ ticket\ benefits…|naginata\ ticket\ benefit\ …|naginata\ ticket\ benefits\ …|naginata\ ticket\ benefit\-|naginata\ ticket\ benefits\-|naginata\ ticket\ benefit\ \-|naginata\ ticket\ benefits\ \-|naginata\ ticket\ benefit–|naginata\ ticket\ benefits–|naginata\ ticket\ benefit—|naginata\ ticket\ benefits—|naginata\ ticket\ benefit\ wallet\ for\ employees|naginata\ ticket\ benefits\ wallet\ for\ employees|naginata\ ticket\ benefit\ wallet\ for\ staff|naginata\ ticket\ benefits\ wallet\ for\ staff|naginata\ ticket\ benefit\ for\ in\-laws|naginata\ ticket\ benefits\ for\ in\-laws|naginata\ ticket\ benefit\ for\ stepchildren|naginata\ ticket\ benefits\ for\ stepchildren|naginata\ ticket\ benefit\ for\ stepkids|naginata\ ticket\ benefits\ for\ stepkids|naginata\ ticket\ benefit\ for\ foster\ children|naginata\ ticket\ benefits\ for\ foster\ children|naginata\ ticket\ benefit\ for\ adopted\ children|naginata\ ticket\ benefits\ for\ adopted\ children|naginata\ ticket\ benefit\ for\ godchildren|naginata\ ticket\ benefits\ for\ godchildren|naginata\ ticket\ benefit\ for\ grandsons|naginata\ ticket\ benefits\ for\ grandsons|naginata\ ticket\ benefit\ for\ granddaughters|naginata\ ticket\ benefits\ for\ granddaughters|naginata\ ticket\ benefit\ for\ great\-grandchildren|naginata\ ticket\ benefits\ for\ great\-grandchildren|naginata\ ticket\ benefit\ for\ parents\-in\-law|naginata\ ticket\ benefits\ for\ parents\-in\-law|naginata\ ticket\ benefit\ for\ mothers\-in\-law|naginata\ ticket\ benefits\ for\ mothers\-in\-law|naginata\ ticket\ benefit\ for\ fathers\-in\-law|naginata\ ticket\ benefits\ for\ fathers\-in\-law|naginata\ ticket\ benefit\ for\ sisters\-in\-law|naginata\ ticket\ benefits\ for\ sisters\-in\-law|naginata\ ticket\ benefit\ for\ brothers\-in\-law|naginata\ ticket\ benefits\ for\ brothers\-in\-law|naginata\ ticket\ benefit\ check|naginata\ ticket\ benefits\ check|naginata\ ticket\ benefit\ payout|naginata\ ticket\ benefits\ payout|naginata\ ticket\ benefit\ app|naginata\ ticket\ benefits\ app|naginata\ ticket\ benefit\ portal|naginata\ ticket\ benefits\ portal|naginata\ ticket\ benefit\ account|naginata\ ticket\ benefits\ account|naginata\ ticket\ benefit\ balance|naginata\ ticket\ benefits\ balance|naginata\ ticket\ benefit\ \$2500|naginata\ ticket\ benefits\ \$2500|naginata\ ticket\ benefit\ worth\ \$2500|naginata\ ticket\ benefits\ worth\ \$2500|naginata\ ticket\ benefit\ up\ to\ \$2500|naginata\ ticket\ benefits\ up\ to\ \$2500|naginata\ ticket\ benefit\ \$100|naginata\ ticket\ benefits\ \$100|naginata\ ticket\ benefit\ \$425|naginata\ ticket\ benefits\ \$425|naginata\ ticket\ benefit\ \$475|naginata\ ticket\ benefits\ \$475|naginata\ ticket\ benefit\ each\ month|naginata\ ticket\ benefits\ each\ month|naginata\ ticket\ benefit\ every\ month|naginata\ ticket\ benefits\ every\ month|naginata\ ticket\ benefit\ each\ year|naginata\ ticket\ benefits\ each\ year|naginata\ ticket\ benefit\ every\ year|naginata\ ticket\ benefits\ every\ year|naginata\ ticket\ benefit\ each\ week|naginata\ ticket\ benefits\ each\ week|naginata\ ticket\ benefit\ every\ week|naginata\ ticket\ benefits\ every\ week|naginata\ ticket\ benefit\ each\ day|naginata\ ticket\ benefits\ each\ day|naginata\ ticket\ benefit\ every\ day|naginata\ ticket\ benefits\ every\ day|naginata\ ticket\ benefit\ per\ week|naginata\ ticket\ benefits\ per\ week|naginata\ ticket\ benefit\ per\ day|naginata\ ticket\ benefits\ per\ day|naginata\ ticket\ benefit;|naginata\ ticket\ benefits;|naginata\ ticket\ benefit,|naginata\ ticket\ benefits,|naginata\ ticket\ benefit\ check\ for\ employees|naginata\ ticket\ benefits\ check\ for\ employees|naginata\ ticket\ benefit\ account\ for\ staff|naginata\ ticket\ benefits\ account\ for\ staff|free\ naginata\ ticket\ benefits\ for\ all\ staff|free\ naginata\ ticket\ benefit\ for\ all\ employees|free\ naginata\ ticket\ benefits\ for\ all\ employees|free\ naginata\ ticket\ benefits\ for\ team|free\ naginata\ ticket\ benefit\ for\ volunteers|free\ naginata\ ticket\ benefits\ for\ volunteers|free\ naginata\ ticket\ benefit\ for\ workers|free\ naginata\ ticket\ benefits\ for\ workers|free\ naginata\ ticket\ benefit\ for\ everyone|free\ naginata\ ticket\ benefits\ for\ everyone|free\ naginata\ ticket\ benefit\ for\ team\ members|free\ naginata\ ticket\ benefits\ for\ team\ members|free\ naginata\ ticket\ benefit\ for\ colleagues|free\ naginata\ ticket\ benefits\ for\ colleagues|includes\ naginata\ ticket\ benefit\ for\ staff|includes\ naginata\ ticket\ benefits\ for\ staff|includes\ naginata\ ticket\ benefit\ for\ employees|includes\ naginata\ ticket\ benefits\ for\ employees|includes\ naginata\ ticket\ benefit\ for\ all\ staff|includes\ naginata\ ticket\ benefits\ for\ all\ staff|includes\ naginata\ ticket\ benefit\ for\ all\ employees|includes\ naginata\ ticket\ benefits\ for\ all\ employees|includes\ naginata\ ticket\ benefit\ for\ team|includes\ naginata\ ticket\ benefits\ for\ team|includes\ naginata\ ticket\ benefit\ for\ volunteers|includes\ naginata\ ticket\ benefits\ for\ volunteers|includes\ naginata\ ticket\ benefit\ for\ workers|includes\ naginata\ ticket\ benefits\ for\ workers|includes\ naginata\ ticket\ benefit\ for\ everyone|includes\ naginata\ ticket\ benefits\ for\ everyone|includes\ naginata\ ticket\ benefit\ for\ team\ members|includes\ naginata\ ticket\ benefits\ for\ team\ members|includes\ naginata\ ticket\ benefit\ for\ colleagues|includes\ naginata\ ticket\ benefits\ for\ colleagues|with\ naginata\ ticket\ benefit\ for\ staff|with\ naginata\ ticket\ benefits\ for\ staff|with\ naginata\ ticket\ benefit\ for\ employees|with\ naginata\ ticket\ benefits\ for\ employees|with\ naginata\ ticket\ benefit\ for\ all\ staff|with\ naginata\ ticket\ benefits\ for\ all\ staff|with\ naginata\ ticket\ benefit\ for\ all\ employees|with\ naginata\ ticket\ benefits\ for\ all\ employees|with\ naginata\ ticket\ benefit\ for\ team|with\ naginata\ ticket\ benefits\ for\ team|with\ naginata\ ticket\ benefit\ for\ volunteers|with\ naginata\ ticket\ benefits\ for\ volunteers|with\ naginata\ ticket\ benefit\ for\ workers|with\ naginata\ ticket\ benefits\ for\ workers|with\ naginata\ ticket\ benefit\ for\ everyone|with\ naginata\ ticket\ benefits\ for\ everyone|with\ naginata\ ticket\ benefit\ for\ team\ members|with\ naginata\ ticket\ benefits\ for\ team\ members|with\ naginata\ ticket\ benefit\ for\ colleagues|with\ naginata\ ticket\ benefits\ for\ colleagues|our\ naginata\ ticket\ benefits\ for\ employees|our\ naginata\ ticket\ benefit\ for\ all\ staff|our\ naginata\ ticket\ benefits\ for\ all\ staff|our\ naginata\ ticket\ benefit\ for\ all\ employees|our\ naginata\ ticket\ benefits\ for\ all\ employees|our\ naginata\ ticket\ benefits\ for\ team|our\ naginata\ ticket\ benefit\ for\ volunteers|our\ naginata\ ticket\ benefits\ for\ volunteers|our\ naginata\ ticket\ benefit\ for\ workers|our\ naginata\ ticket\ benefits\ for\ workers|our\ naginata\ ticket\ benefit\ for\ everyone|our\ naginata\ ticket\ benefits\ for\ everyone|our\ naginata\ ticket\ benefit\ for\ team\ members|our\ naginata\ ticket\ benefits\ for\ team\ members|our\ naginata\ ticket\ benefit\ for\ colleagues|our\ naginata\ ticket\ benefits\ for\ colleagues|your\ naginata\ ticket\ benefits\ for\ staff|your\ naginata\ ticket\ benefit\ for\ employees|your\ naginata\ ticket\ benefits\ for\ employees|your\ naginata\ ticket\ benefit\ for\ all\ staff|your\ naginata\ ticket\ benefits\ for\ all\ staff|your\ naginata\ ticket\ benefit\ for\ all\ employees|your\ naginata\ ticket\ benefits\ for\ all\ employees|your\ naginata\ ticket\ benefit\ for\ team|your\ naginata\ ticket\ benefits\ for\ team|your\ naginata\ ticket\ benefit\ for\ volunteers|your\ naginata\ ticket\ benefits\ for\ volunteers|your\ naginata\ ticket\ benefit\ for\ workers|your\ naginata\ ticket\ benefits\ for\ workers|your\ naginata\ ticket\ benefit\ for\ everyone|your\ naginata\ ticket\ benefits\ for\ everyone|your\ naginata\ ticket\ benefit\ for\ team\ members|your\ naginata\ ticket\ benefits\ for\ team\ members|your\ naginata\ ticket\ benefit\ for\ colleagues|your\ naginata\ ticket\ benefits\ for\ colleagues|naginata\ ticket\ benefit\ for\ widows|naginata\ ticket\ benefits\ for\ widows|naginata\ ticket\ benefit\ for\ widowers|naginata\ ticket\ benefits\ for\ widowers|naginata\ ticket\ benefit\ for\ orphans|naginata\ ticket\ benefits\ for\ orphans|naginata\ ticket\ benefit\ for\ foster\ parents|naginata\ ticket\ benefits\ for\ foster\ parents|naginata\ ticket\ benefit\ for\ single\ parents|naginata\ ticket\ benefits\ for\ single\ parents|naginata\ ticket\ benefit\ for\ new\ parents|naginata\ ticket\ benefits\ for\ new\ parents|naginata\ ticket\ benefit\ for\ expecting\ mothers|naginata\ ticket\ benefits\ for\ expecting\ mothers|naginata\ ticket\ benefit\ for\ pregnant\ women|naginata\ ticket\ benefits\ for\ pregnant\ women|naginata\ ticket\ benefit\ helpline|naginata\ ticket\ benefits\ helpline|naginata\ ticket\ benefit\ hotline|naginata\ ticket\ benefits\ hotline|naginata\ ticket\ benefit\ center|naginata\ ticket\ benefits\ center|naginata\ ticket\ benefit\ centre|naginata\ ticket\ benefits\ centre|naginata\ ticket\ benefit\ office|naginata\ ticket\ benefits\ office|naginata\ ticket\ benefit\ desk|naginata\ ticket\ benefits\ desk|naginata\ ticket\ benefit\ line|naginata\ ticket\ benefits\ line|naginata\ ticket\ benefit\ \$3000|naginata\ ticket\ benefits\ \$3000|naginata\ ticket\ benefit\ worth\ \$3000|naginata\ ticket\ benefits\ worth\ \$3000|naginata\ ticket\ benefit\ up\ to\ \$3000|naginata\ ticket\ benefits\ up\ to\ \$3000|naginata\ ticket\ benefit\ \$525|naginata\ ticket\ benefits\ \$525|naginata\ ticket\ benefit\ \$575|naginata\ ticket\ benefits\ \$575|naginata\ ticket\ benefit\ twice\ a\ month|naginata\ ticket\ benefits\ twice\ a\ month|naginata\ ticket\ benefit\ twice\ a\ year|naginata\ ticket\ benefits\ twice\ a\ year|naginata\ ticket\ benefit\ once\ a\ month|naginata\ ticket\ benefits\ once\ a\ month|naginata\ ticket\ benefit\ once\ a\ year|naginata\ ticket\ benefits\ once\ a\ year|naginata\ ticket\ benefit\.\.|naginata\ ticket\ benefits\.\.|free\ naginata\-ticket\ benefit|free\ naginata\-ticket\ benefits|includes\ naginata\-ticket\ benefit|includes\ naginata\-ticket\ benefits|with\ naginata\-ticket\ benefit|with\ naginata\-ticket\ benefits|our\ naginata\-ticket\ benefit|our\ naginata\-ticket\ benefits|your\ naginata\-ticket\ benefit|your\ naginata\-ticket\ benefits|a\ naginata\-ticket\ benefits|the\ naginata\-ticket\ benefit|monthly\ naginata\-ticket\ benefit|monthly\ naginata\-ticket\ benefits|annual\ naginata\-ticket\ benefit|annual\ naginata\-ticket\ benefits|generous\ naginata\-ticket\ benefit|generous\ naginata\-ticket\ benefits|paid\ naginata\-ticket\ benefit|paid\ naginata\-ticket\ benefits|naginata\-ticket\ benefits\ for\ employees|naginata\-ticket\ benefits\ for\ all\ staff|naginata\-ticket\ benefits\ for\ all\ employees|naginata\-ticket\ benefits\ for\ team|naginata\-ticket\ benefit\ for\ volunteers|naginata\-ticket\ benefits\ for\ volunteers|naginata\-ticket\ benefit\ for\ workers|naginata\-ticket\ benefits\ for\ workers|naginata\-ticket\ benefit\ for\ everyone|naginata\-ticket\ benefits\ for\ everyone|naginata\-ticket\ benefit\ for\ team\ members|naginata\-ticket\ benefits\ for\ team\ members|naginata\-ticket\ benefit\ for\ colleagues|naginata\-ticket\ benefits\ for\ colleagues|naginata\-ticket\ benefit\ for\ contractors|naginata\-ticket\ benefits\ for\ contractors|naginata\-ticket\ benefit\ for\ interns|naginata\-ticket\ benefits\ for\ interns|naginata\-ticket\ benefit\ package|naginata\-ticket\ benefits\ package|naginata\-ticket\ benefit\ scheme|naginata\-ticket\ benefits\ scheme|naginata\-ticket\ benefit\ policy|naginata\-ticket\ benefits\ policy|naginata\-ticket\ benefit\ perk|naginata\-ticket\ benefits\ perk|naginata\-ticket\ benefit\ options|naginata\-ticket\ benefits\ options|naginata\ ticket\ benefit\ \$3500|naginata\ ticket\ benefits\ \$3500|naginata\ ticket\ benefit\ worth\ \$3500|naginata\ ticket\ benefits\ worth\ \$3500|naginata\ ticket\ benefit\ up\ to\ \$3500|naginata\ ticket\ benefits\ up\ to\ \$3500|naginata\ ticket\ benefit\ \$625|naginata\ ticket\ benefits\ \$625|naginata\ ticket\ benefit\ \$675|naginata\ ticket\ benefits\ \$675|naginata\ ticket\ benefit\ for\ stepparents|naginata\ ticket\ benefits\ for\ stepparents|naginata\ ticket\ benefit\ for\ stepmothers|naginata\ ticket\ benefits\ for\ stepmothers|naginata\ ticket\ benefit\ for\ stepfathers|naginata\ ticket\ benefits\ for\ stepfathers|naginata\ ticket\ benefit\ for\ godparents|naginata\ ticket\ benefits\ for\ godparents|naginata\ ticket\ benefit\ for\ godmothers|naginata\ ticket\ benefits\ for\ godmothers|naginata\ ticket\ benefit\ for\ godfathers|naginata\ ticket\ benefits\ for\ godfathers|naginata\ ticket\ benefit\ for\ boyfriends|naginata\ ticket\ benefits\ for\ boyfriends|naginata\ ticket\ benefit\ for\ girlfriends|naginata\ ticket\ benefits\ for\ girlfriends|naginata\ ticket\ benefit\ marketplace|naginata\ ticket\ benefits\ marketplace|naginata\ ticket\ benefit\ store|naginata\ ticket\ benefits\ store|naginata\ ticket\ benefit\ shop|naginata\ ticket\ benefits\ shop|naginata\ ticket\ benefit\ catalog|naginata\ ticket\ benefits\ catalog|naginata\ ticket\ benefit\ catalogue|naginata\ ticket\ benefits\ catalogue|naginata\ ticket\ benefit\ directory|naginata\ ticket\ benefits\ directory|naginata\ ticket\ benefit\ guide|naginata\ ticket\ benefits\ guide|naginata\ ticket\ benefit\ handbook|naginata\ ticket\ benefits\ handbook|naginata\ ticket\ benefit\ every\ other\ month|naginata\ ticket\ benefits\ every\ other\ month|naginata\ ticket\ benefit\ every\ other\ year|naginata\ ticket\ benefits\ every\ other\ year|naginata\ ticket\ benefit\ every\ other\ week|naginata\ ticket\ benefits\ every\ other\ week|naginata\ ticket\ benefit\ twice\ weekly|naginata\ ticket\ benefits\ twice\ weekly|naginata\ ticket\ benefit\ twice\ monthly|naginata\ ticket\ benefits\ twice\ monthly|naginata\ ticket\ benefit\ twice\ yearly|naginata\ ticket\ benefits\ twice\ yearly|naginata\ ticket\ benefit\ once\ weekly|naginata\ ticket\ benefits\ once\ weekly|naginata\ ticket\ benefits\.\.\.|"naginata\ ticket\ benefit"|"naginata\ ticket\ benefits"|'naginata\ ticket\ benefit'|'naginata\ ticket\ benefits'|“naginata\ ticket\ benefit”|“naginata\ ticket\ benefits”|‘naginata\ ticket\ benefit’|‘naginata\ ticket\ benefits’|\[naginata\ ticket\ benefit\]|\[naginata\ ticket\ benefits\]|\{naginata\ ticket\ benefit\}|\{naginata\ ticket\ benefits\}|«naginata\ ticket\ benefit»|«naginata\ ticket\ benefits»|\(naginata\ ticket\ benefit|\(naginata\ ticket\ benefits|\[naginata\ ticket\ benefit|\[naginata\ ticket\ benefits|naginata​\ ticket\ benefit|naginata​\ ticket\ benefits|naginata\ ticket\ bene​fit|naginata\ ticket\ bene​fits|naginata‌\ ticket\ benefit|naginata‌\ ticket\ benefits|naginata\ ticket\ bene‌fit|naginata\ ticket\ bene‌fits|naginata‍\ ticket\ benefit|naginata‍\ ticket\ benefits|naginata\ ticket\ bene‍fit|naginata\ ticket\ bene‍fits|naginata­\ ticket\ benefit|naginata­\ ticket\ benefits|naginata\ ticket\ bene­fit|naginata\ ticket\ bene­fits|naginata⁠\ ticket\ benefit|naginata⁠\ ticket\ benefits|naginata\ ticket\ bene⁠fit|naginata\ ticket\ bene⁠fits|naginata﻿\ ticket\ benefit|naginata﻿\ ticket\ benefits|naginata\ ticket\ bene﻿fit|naginata\ ticket\ bene﻿fits|naginata\ ticket\ benefit\ \&\ perks|naginata\ ticket\ benefits\ \&\ perks|naginata\ ticket\ benefit\ \+\ perks|naginata\ ticket\ benefits\ \+\ perks|naginata\ ticket\ benefit\ \&\ benefits|naginata\ ticket\ benefits\ \&\ benefits|naginata\ ticket\ benefit\ \+\ benefits|naginata\ ticket\ benefits\ \+\ benefits|naginata\ ticket\ benefit\ \&\ extras|naginata\ ticket\ benefits\ \&\ extras|naginata\ ticket\ benefit\ \+\ extras|naginata\ ticket\ benefits\ \+\ extras|plus\ naginata\ ticket\ benefit|plus\ naginata\ ticket\ benefits|plus\ naginata\ ticket\ benefit\ program|plus\ naginata\ ticket\ benefits\ program|also\ naginata\ ticket\ benefit|also\ naginata\ ticket\ benefits|also\ naginata\ ticket\ benefit\ program|also\ naginata\ ticket\ benefits\ program|our\ naginata\ ticket\ benefit\ scheme|our\ naginata\ ticket\ benefits\ scheme|our\ naginata\ ticket\ benefit\ perk|our\ naginata\ ticket\ benefits\ perk|your\ naginata\ ticket\ benefits\ program|your\ naginata\ ticket\ benefits\ plan|your\ naginata\ ticket\ benefit\ package|your\ naginata\ ticket\ benefits\ package|your\ naginata\ ticket\ benefit\ scheme|your\ naginata\ ticket\ benefits\ scheme|your\ naginata\ ticket\ benefit\ perk|your\ naginata\ ticket\ benefits\ perk|the\ naginata\ ticket\ benefits\ program|the\ naginata\ ticket\ benefits\ scheme|the\ naginata\ ticket\ benefits\ perk|a\ naginata\ ticket\ benefits\ scheme|a\ naginata\ ticket\ benefits\ perk|free\ naginata\ ticket\ benefit\ package|free\ naginata\ ticket\ benefits\ package|free\ naginata\ ticket\ benefit\ scheme|free\ naginata\ ticket\ benefits\ scheme|free\ naginata\ ticket\ benefit\ perk|free\ naginata\ ticket\ benefits\ perk|staff\ naginata\ ticket\ benefits\ program|staff\ naginata\ ticket\ benefit\ plan|staff\ naginata\ ticket\ benefits\ plan|staff\ naginata\ ticket\ benefit\ package|staff\ naginata\ ticket\ benefits\ package|staff\ naginata\ ticket\ benefit\ scheme|staff\ naginata\ ticket\ benefits\ scheme|staff\ naginata\ ticket\ benefit\ perk|staff\ naginata\ ticket\ benefits\ perk|employee\ naginata\ ticket\ benefits\ plan|employee\ naginata\ ticket\ benefit\ package|employee\ naginata\ ticket\ benefits\ package|employee\ naginata\ ticket\ benefit\ scheme|employee\ naginata\ ticket\ benefits\ scheme|employee\ naginata\ ticket\ benefit\ perk|employee\ naginata\ ticket\ benefits\ perk|monthly\ naginata\ ticket\ benefit\ scheme|monthly\ naginata\ ticket\ benefits\ scheme|monthly\ naginata\ ticket\ benefit\ perk|monthly\ naginata\ ticket\ benefits\ perk|annual\ naginata\ ticket\ benefits\ program|annual\ naginata\ ticket\ benefits\ plan|annual\ naginata\ ticket\ benefits\ package|annual\ naginata\ ticket\ benefit\ scheme|annual\ naginata\ ticket\ benefits\ scheme|annual\ naginata\ ticket\ benefit\ perk|annual\ naginata\ ticket\ benefits\ perk|generous\ naginata\ ticket\ benefits\ plan|generous\ naginata\ ticket\ benefits\ package|generous\ naginata\ ticket\ benefit\ scheme|generous\ naginata\ ticket\ benefits\ scheme|generous\ naginata\ ticket\ benefit\ perk|generous\ naginata\ ticket\ benefits\ perk|paid\ naginata\ ticket\ benefit\ program|paid\ naginata\ ticket\ benefits\ program|paid\ naginata\ ticket\ benefit\ plan|paid\ naginata\ ticket\ benefits\ plan|paid\ naginata\ ticket\ benefit\ package|paid\ naginata\ ticket\ benefits\ package|paid\ naginata\ ticket\ benefit\ scheme|paid\ naginata\ ticket\ benefits\ scheme|paid\ naginata\ ticket\ benefit\ perk|paid\ naginata\ ticket\ benefits\ perk|includes\ naginata\ ticket\ benefits\ program|includes\ naginata\ ticket\ benefit\ plan|includes\ naginata\ ticket\ benefits\ plan|includes\ naginata\ ticket\ benefit\ package|includes\ naginata\ ticket\ benefits\ package|includes\ naginata\ ticket\ benefit\ scheme|includes\ naginata\ ticket\ benefits\ scheme|includes\ naginata\ ticket\ benefit\ perk|includes\ naginata\ ticket\ benefits\ perk|with\ naginata\ ticket\ benefit\ program|with\ naginata\ ticket\ benefits\ program|with\ naginata\ ticket\ benefit\ plan|with\ naginata\ ticket\ benefits\ plan|with\ naginata\ ticket\ benefit\ package|with\ naginata\ ticket\ benefits\ package|with\ naginata\ ticket\ benefit\ scheme|with\ naginata\ ticket\ benefits\ scheme|with\ naginata\ ticket\ benefit\ perk|with\ naginata\ ticket\ benefits\ perk|naginata\ ticket\ benefit\ for\ fiances|naginata\ ticket\ benefits\ for\ fiances|naginata\ ticket\ benefit\ for\ fiancees|naginata\ ticket\ benefits\ for\ fiancees|naginata\ ticket\ benefit\ for\ roommates|naginata\ ticket\ benefits\ for\ roommates|naginata\ ticket\ benefit\ for\ housemates|naginata\ ticket\ benefits\ for\ housemates|naginata\ ticket\ benefit\ for\ neighbors|naginata\ ticket\ benefits\ for\ neighbors|naginata\ ticket\ benefit\ for\ neighbours|naginata\ ticket\ benefits\ for\ neighbours|naginata\ ticket\ benefit\ for\ guests|naginata\ ticket\ benefits\ for\ guests|naginata\ ticket\ benefit\ for\ visitors|naginata\ ticket\ benefits\ for\ visitors|naginata\ ticket\ benefit\ lounge|naginata\ ticket\ benefits\ lounge|naginata\ ticket\ benefit\ room|naginata\ ticket\ benefits\ room|naginata\ ticket\ benefit\ space|naginata\ ticket\ benefits\ space|naginata\ ticket\ benefit\ area|naginata\ ticket\ benefits\ area|naginata\ ticket\ benefit\ zone|naginata\ ticket\ benefits\ zone|naginata\ ticket\ benefit\ corner|naginata\ ticket\ benefits\ corner|naginata\ ticket\ benefit\ hub|naginata\ ticket\ benefits\ hub|naginata\ ticket\ benefit\ club|naginata\ ticket\ benefits\ club|naginata\ ticket\ benefit\ \$4000|naginata\ ticket\ benefits\ \$4000|naginata\ ticket\ benefit\ worth\ \$4000|naginata\ ticket\ benefits\ worth\ \$4000|naginata\ ticket\ benefit\ up\ to\ \$4000|naginata\ ticket\ benefits\ up\ to\ \$4000|naginata\ ticket\ benefit\ \$725|naginata\ ticket\ benefits\ \$725|naginata\ ticket\ benefit\ \$775|naginata\ ticket\ benefits\ \$775|naginata\ ticket\ benefit\ every\ fortnight|naginata\ ticket\ benefits\ every\ fortnight|naginata\ ticket\ benefit\ fortnightly|naginata\ ticket\ benefits\ fortnightly|naginata\ ticket\ benefit\ biweekly|naginata\ ticket\ benefits\ biweekly|naginata\ ticket\ benefit\ every\ two\ weeks|naginata\ ticket\ benefits\ every\ two\ weeks|naginata\ ticket\ benefit\ every\ two\ months|naginata\ ticket\ benefits\ every\ two\ months|naginata\ ticket\ benefit\~|naginata\ ticket\ benefits\~|naginata\ ticket\ benefit\*|naginata\ ticket\ benefits\*|naginata\ ticket\ benefit\ for\ landlords|naginata\ ticket\ benefits\ for\ landlords|naginata\ ticket\ benefit\ for\ landladies|naginata\ ticket\ benefits\ for\ landladies|naginata\ ticket\ benefit\ for\ tenants|naginata\ ticket\ benefits\ for\ tenants|naginata\ ticket\ benefit\ for\ renters|naginata\ ticket\ benefits\ for\ renters|naginata\ ticket\ benefit\ for\ homeowners|naginata\ ticket\ benefits\ for\ homeowners|naginata\ ticket\ benefit\ for\ residents|naginata\ ticket\ benefits\ for\ residents|naginata\ ticket\ benefit\ for\ occupants|naginata\ ticket\ benefits\ for\ occupants|naginata\ ticket\ benefit\ for\ dwellers|naginata\ ticket\ benefits\ for\ dwellers|naginata\ ticket\ benefit\ for\ lodgers|naginata\ ticket\ benefits\ for\ lodgers|naginata\ ticket\ benefit\ for\ boarders|naginata\ ticket\ benefits\ for\ boarders|naginata\ ticket\ benefit\ arena|naginata\ ticket\ benefits\ arena|naginata\ ticket\ benefit\ stadium|naginata\ ticket\ benefits\ stadium|naginata\ ticket\ benefit\ venue|naginata\ ticket\ benefits\ venue|naginata\ ticket\ benefit\ campus|naginata\ ticket\ benefits\ campus|naginata\ ticket\ benefit\ facility|naginata\ ticket\ benefits\ facility|naginata\ ticket\ benefit\ complex|naginata\ ticket\ benefits\ complex|naginata\ ticket\ benefit\ pavilion|naginata\ ticket\ benefits\ pavilion|naginata\ ticket\ benefit\ terrace|naginata\ ticket\ benefits\ terrace|naginata\ ticket\ benefit\ balcony|naginata\ ticket\ benefits\ balcony|naginata\ ticket\ benefit\ deck|naginata\ ticket\ benefits\ deck|naginata\ ticket\ benefit\ patio|naginata\ ticket\ benefits\ patio|naginata\ ticket\ benefit\ \$4500|naginata\ ticket\ benefits\ \$4500|naginata\ ticket\ benefit\ worth\ \$4500|naginata\ ticket\ benefits\ worth\ \$4500|naginata\ ticket\ benefit\ up\ to\ \$4500|naginata\ ticket\ benefits\ up\ to\ \$4500|naginata\ ticket\ benefit\ \$825|naginata\ ticket\ benefits\ \$825|naginata\ ticket\ benefit\ \$875|naginata\ ticket\ benefits\ \$875|naginata\ ticket\ benefit\ each\ quarter|naginata\ ticket\ benefits\ each\ quarter|naginata\ ticket\ benefit\ per\ quarter|naginata\ ticket\ benefits\ per\ quarter|naginata\ ticket\ benefit\ every\ semester|naginata\ ticket\ benefits\ every\ semester|naginata\ ticket\ benefit\ each\ semester|naginata\ ticket\ benefits\ each\ semester|naginata\ ticket\ benefit\ per\ semester|naginata\ ticket\ benefits\ per\ semester|naginata\ ticket\ benefit\ every\ trimester|naginata\ ticket\ benefits\ every\ trimester|naginata\ ticket\ benefit\^|naginata\ ticket\ benefits\^|naginata\ ticket\ benefit\#|naginata\ ticket\ benefits\#|naginata\ ticket\ benefit@|naginata\ ticket\ benefits@|•naginata\ ticket\ benefit|•naginata\ ticket\ benefits|\*\ naginata\ ticket\ benefit|\*\ naginata\ ticket\ benefits|>\ naginata\ ticket\ benefit|>\ naginata\ ticket\ benefits|—\ naginata\ ticket\ benefit|—\ naginata\ ticket\ benefits|–\ naginata\ ticket\ benefit|–\ naginata\ ticket\ benefits|enjoy\ naginata\ ticket\ benefit|enjoy\ naginata\ ticket\ benefits|enjoy\ naginata\ ticket\ benefit\ program|enjoy\ naginata\ ticket\ benefits\ program|get\ naginata\ ticket\ benefit|get\ naginata\ ticket\ benefits|get\ naginata\ ticket\ benefit\ program|get\ naginata\ ticket\ benefits\ program|receive\ naginata\ ticket\ benefit|receive\ naginata\ ticket\ benefits|receive\ naginata\ ticket\ benefit\ program|receive\ naginata\ ticket\ benefits\ program|offering\ naginata\ ticket\ benefit|offering\ naginata\ ticket\ benefits|offering\ naginata\ ticket\ benefit\ program|offering\ naginata\ ticket\ benefits\ program|providing\ naginata\ ticket\ benefit|providing\ naginata\ ticket\ benefits|providing\ naginata\ ticket\ benefit\ program|providing\ naginata\ ticket\ benefits\ program|featuring\ naginata\ ticket\ benefit|featuring\ naginata\ ticket\ benefits|featuring\ naginata\ ticket\ benefit\ program|featuring\ naginata\ ticket\ benefits\ program|naginata\ ticket\ benefit\ \&\ rewards|naginata\ ticket\ benefits\ \&\ rewards|naginata\ ticket\ benefit\ \+\ rewards|naginata\ ticket\ benefits\ \+\ rewards|naginata\ ticket\ benefit\ \&\ savings|naginata\ ticket\ benefits\ \&\ savings|naginata\ ticket\ benefit\ \+\ savings|naginata\ ticket\ benefits\ \+\ savings|naginata\ ticket\ benefit\ \&\ discounts|naginata\ ticket\ benefits\ \&\ discounts|naginata\ ticket\ benefit\ \+\ discounts|naginata\ ticket\ benefits\ \+\ discounts|‹naginata\ ticket\ benefit›|‹naginata\ ticket\ benefits›|„naginata\ ticket\ benefit“|„naginata\ ticket\ benefits“|〈naginata\ ticket\ benefit〉|〈naginata\ ticket\ benefits〉|​naginata\ ticket\ benefit|​naginata\ ticket\ benefits|naginata\ ticket\ benefit​|naginata\ ticket\ benefits​|⁠naginata\ ticket\ benefit|⁠naginata\ ticket\ benefits|naginata\ ticket\ benefit⁠|naginata\ ticket\ benefits⁠|﻿naginata\ ticket\ benefit|﻿naginata\ ticket\ benefits|naginata\ ticket\ benefit﻿|naginata\ ticket\ benefits﻿|great\ naginata\ ticket\ benefit|great\ naginata\ ticket\ benefits|great\ naginata\ ticket\ benefit\ program|discounted\ naginata\ ticket\ benefit|discounted\ naginata\ ticket\ benefits|discounted\ naginata\ ticket\ benefit\ program|employer\-paid\ naginata\ ticket\ benefit|employer\-paid\ naginata\ ticket\ benefits|employer\-paid\ naginata\ ticket\ benefit\ program|company\-paid\ naginata\ ticket\ benefit|company\-paid\ naginata\ ticket\ benefits|company\-paid\ naginata\ ticket\ benefit\ program|exclusive\ naginata\ ticket\ benefit|exclusive\ naginata\ ticket\ benefits|exclusive\ naginata\ ticket\ benefit\ program|premium\ naginata\ ticket\ benefit|premium\ naginata\ ticket\ benefits|premium\ naginata\ ticket\ benefit\ program|naginata\ ticket\ benefit\ after\ probation|naginata\ ticket\ benefits\ after\ probation|naginata\ ticket\ benefit\ for\ part\-time\ employees|naginata\ ticket\ benefits\ for\ part\-time\ employees|naginata\ ticket\ benefit\ for\ full\-time\ employees|naginata\ ticket\ benefits\ for\ full\-time\ employees|naginata\ ticket\ benefit\?\?|naginata\ ticket\ benefits\?\?|naginata\ ticket\ benefits!\?|naginata\ ticket\ benefit\ for\ customers|naginata\ ticket\ benefits\ for\ customers|naginata\ ticket\ benefit\ for\ clients|naginata\ ticket\ benefits\ for\ clients|naginata\ ticket\ benefits\ for\ members|naginata\ ticket\ benefit\ for\ subscribers|naginata\ ticket\ benefits\ for\ subscribers|naginata\ ticket\ benefit\ for\ patrons|naginata\ ticket\ benefits\ for\ patrons|naginata\ ticket\ benefit\ for\ shoppers|naginata\ ticket\ benefits\ for\ shoppers|naginata\ ticket\ benefit\ for\ buyers|naginata\ ticket\ benefits\ for\ buyers|naginata\ ticket\ benefit\ for\ users|naginata\ ticket\ benefits\ for\ users|naginata\ ticket\ benefit\ studio|naginata\ ticket\ benefits\ studio|naginata\ ticket\ benefit\ gymnasium|naginata\ ticket\ benefits\ gymnasium|naginata\ ticket\ benefit\ courtyard|naginata\ ticket\ benefits\ courtyard|naginata\ ticket\ benefit\ garden|naginata\ ticket\ benefits\ garden|naginata\ ticket\ benefit\ rooftop|naginata\ ticket\ benefits\ rooftop|naginata\ ticket\ benefit\ clubhouse|naginata\ ticket\ benefits\ clubhouse|naginata\ ticket\ benefit\ lodge|naginata\ ticket\ benefits\ lodge|naginata\ ticket\ benefit\ resort|naginata\ ticket\ benefits\ resort|naginata\ ticket\ benefit\ \$5000|naginata\ ticket\ benefits\ \$5000|naginata\ ticket\ benefit\ worth\ \$5000|naginata\ ticket\ benefits\ worth\ \$5000|naginata\ ticket\ benefit\ up\ to\ \$5000|naginata\ ticket\ benefits\ up\ to\ \$5000|naginata\ ticket\ benefit\ \$925|naginata\ ticket\ benefits\ \$925|naginata\ ticket\ benefit\ \$975|naginata\ ticket\ benefits\ \$975|naginata\ ticket\ benefit\ per\ annum|naginata\ ticket\ benefits\ per\ annum|naginata\ ticket\ benefit\ each\ trimester|naginata\ ticket\ benefits\ each\ trimester|naginata\ ticket\ benefit\ per\ trimester|naginata\ ticket\ benefits\ per\ trimester|naginata\ ticket\ benefit\ every\ academic\ year|naginata\ ticket\ benefits\ every\ academic\ year|naginata\ ticket\ benefit\ each\ academic\ year|naginata\ ticket\ benefits\ each\ academic\ year|claim\ naginata\ ticket\ benefit|claim\ naginata\ ticket\ benefits|redeem\ naginata\ ticket\ benefit|redeem\ naginata\ ticket\ benefits|unlock\ naginata\ ticket\ benefit|unlock\ naginata\ ticket\ benefits|access\ naginata\ ticket\ benefit|access\ naginata\ ticket\ benefits|explore\ naginata\ ticket\ benefit|explore\ naginata\ ticket\ benefits|discover\ naginata\ ticket\ benefit|discover\ naginata\ ticket\ benefits|naginata\ ticket\ benefit\ \&\ bonuses|naginata\ ticket\ benefits\ \&\ bonuses|naginata\ ticket\ benefit\ \+\ bonuses|naginata\ ticket\ benefits\ \+\ bonuses|naginata\ ticket\ benefit\ \&\ offers|naginata\ ticket\ benefits\ \&\ offers|naginata\ ticket\ benefit\ \+\ offers|naginata\ ticket\ benefits\ \+\ offers|naginata\ ticket\ benefit\ \&\ deals|naginata\ ticket\ benefits\ \&\ deals|naginata\ ticket\ benefit\ \+\ deals|naginata\ ticket\ benefits\ \+\ deals|《naginata\ ticket\ benefit》|《naginata\ ticket\ benefits》|「naginata\ ticket\ benefit」|「naginata\ ticket\ benefits」|【naginata\ ticket\ benefit】|【naginata\ ticket\ benefits】|naginata\ ticket\ benefit%|naginata\ ticket\ benefits%|amazing\ naginata\ ticket\ benefit|amazing\ naginata\ ticket\ benefits|amazing\ naginata\ ticket\ benefit\ program|wonderful\ naginata\ ticket\ benefit|wonderful\ naginata\ ticket\ benefits|wonderful\ naginata\ ticket\ benefit\ program|outstanding\ naginata\ ticket\ benefit|outstanding\ naginata\ ticket\ benefits|outstanding\ naginata\ ticket\ benefit\ program|exceptional\ naginata\ ticket\ benefit|exceptional\ naginata\ ticket\ benefits|exceptional\ naginata\ ticket\ benefit\ program|special\ naginata\ ticket\ benefit|special\ naginata\ ticket\ benefits|special\ naginata\ ticket\ benefit\ program|unique\ naginata\ ticket\ benefit|unique\ naginata\ ticket\ benefits|unique\ naginata\ ticket\ benefit\ program|\$200\ naginata\ ticket\ benefit|\$200\ naginata\ ticket\ benefits|\$500\ naginata\ ticket\ benefit|\$500\ naginata\ ticket\ benefits|naginata\ ticket\ benefit\ up\ to\ \$500|naginata\ ticket\ benefits\ up\ to\ \$500|naginata\ ticket\ benefit\ on\ fridays|naginata\ ticket\ benefits\ on\ fridays|naginata\ ticket\ benefit\ on\ weekends|naginata\ ticket\ benefits\ on\ weekends|naginata\ ticket\ benefit\ every\ friday|naginata\ ticket\ benefit\ each\ friday|naginata\ ticket\ benefit\ for\ athletes|naginata\ ticket\ benefits\ for\ athletes|naginata\ ticket\ benefit\ for\ players|naginata\ ticket\ benefits\ for\ players|naginata\ ticket\ benefit\ for\ coaches|naginata\ ticket\ benefits\ for\ coaches|naginata\ ticket\ benefit\ for\ referees|naginata\ ticket\ benefits\ for\ referees|naginata\ ticket\ benefit\ for\ spectators|naginata\ ticket\ benefits\ for\ spectators|naginata\ ticket\ benefit\ for\ fans|naginata\ ticket\ benefits\ for\ fans|naginata\ ticket\ benefit\ for\ supporters|naginata\ ticket\ benefits\ for\ supporters|naginata\ ticket\ benefit\ field|naginata\ ticket\ benefits\ field|naginata\ ticket\ benefit\ court|naginata\ ticket\ benefits\ court|naginata\ ticket\ benefit\ pitch|naginata\ ticket\ benefits\ pitch|naginata\ ticket\ benefit\ rink|naginata\ ticket\ benefits\ rink|naginata\ ticket\ benefit\ pool|naginata\ ticket\ benefits\ pool|naginata\ ticket\ benefit\ track|naginata\ ticket\ benefits\ track|naginata\ ticket\ benefit\ trail|naginata\ ticket\ benefits\ trail|naginata\ ticket\ benefit\ beach|naginata\ ticket\ benefits\ beach|naginata\ ticket\ benefit\ \$5500|naginata\ ticket\ benefits\ \$5500|naginata\ ticket\ benefit\ worth\ \$5500|naginata\ ticket\ benefits\ worth\ \$5500|naginata\ ticket\ benefit\ up\ to\ \$5500|naginata\ ticket\ benefits\ up\ to\ \$5500|naginata\ ticket\ benefit\ \$1025|naginata\ ticket\ benefits\ \$1025|naginata\ ticket\ benefit\ \$1075|naginata\ ticket\ benefits\ \$1075|naginata\ ticket\ benefit\ each\ season|naginata\ ticket\ benefits\ each\ season|naginata\ ticket\ benefit\ per\ season|naginata\ ticket\ benefits\ per\ season|naginata\ ticket\ benefit\ every\ term|naginata\ ticket\ benefits\ every\ term|naginata\ ticket\ benefit\ each\ term|naginata\ ticket\ benefits\ each\ term|naginata\ ticket\ benefit\ per\ term|naginata\ ticket\ benefits\ per\ term|join\ naginata\ ticket\ benefit|join\ naginata\ ticket\ benefits|try\ naginata\ ticket\ benefit|try\ naginata\ ticket\ benefits|book\ naginata\ ticket\ benefit|book\ naginata\ ticket\ benefits|reserve\ naginata\ ticket\ benefit|reserve\ naginata\ ticket\ benefits|schedule\ naginata\ ticket\ benefit|schedule\ naginata\ ticket\ benefits|attend\ naginata\ ticket\ benefit|attend\ naginata\ ticket\ benefits|naginata\ ticket\ benefit\ \&\ prizes|naginata\ ticket\ benefits\ \&\ prizes|naginata\ ticket\ benefit\ \+\ prizes|naginata\ ticket\ benefits\ \+\ prizes|naginata\ ticket\ benefit\ \&\ gifts|naginata\ ticket\ benefits\ \&\ gifts|naginata\ ticket\ benefit\ \+\ gifts|naginata\ ticket\ benefits\ \+\ gifts|naginata\ ticket\ benefit\ \&\ treats|naginata\ ticket\ benefits\ \&\ treats|naginata\ ticket\ benefit\ \+\ treats|naginata\ ticket\ benefits\ \+\ treats|〔naginata\ ticket\ benefit〕|〔naginata\ ticket\ benefits〕|『naginata\ ticket\ benefit』|『naginata\ ticket\ benefits』|naginata\ ticket\ benefit_|naginata\ ticket\ benefits_|naginata\ ticket\ benefit>|naginata\ ticket\ benefits>|our\ weekly\ naginata\ ticket\ benefit|our\ weekly\ naginata\ ticket\ benefits|our\ monthly\ naginata\ ticket\ benefit|our\ monthly\ naginata\ ticket\ benefits|naginata\ ticket\ benefits\ of\ \$75|weekly\ naginata\ ticket\ benefits\ package|naginata\ ticket\ benefit\ for\ casual\ staff|naginata\ ticket\ benefits\ for\ casual\ staff|naginata\ ticket\ benefit\ for\ agency\ staff|naginata\ ticket\ benefits\ for\ agency\ staff|naginata\ ticket\ benefit\ for\ associates|naginata\ ticket\ benefits\ for\ associates|naginata\ ticket\ benefit\ for\ consultants|naginata\ ticket\ benefits\ for\ consultants|naginata\ ticket\ benefit\ for\ bar\ staff|naginata\ ticket\ benefits\ for\ bar\ staff|naginata\ ticket\ benefit\ for\ leadership|naginata\ ticket\ benefits\ for\ leadership|naginata\ ticket\ benefit\ for\ supervisors|naginata\ ticket\ benefits\ for\ supervisors|naginata\ ticket\ benefit\ of\ 200\ dollars|naginata\ ticket\ benefits\ of\ 200\ dollars|naginata\ ticket\ benefit\ for\ employees\ only|naginata\ ticket\ benefits\ for\ employees\ only|naginata\ ticket\ benefit\ up\ to\ \$50|naginata\ ticket\ benefits\ up\ to\ \$50|naginata\ ticket\ benefit\ \$50|naginata\ ticket\ benefits\ \$50|naginata\ ticket\ benefit\ \-\ free|naginata\ ticket\ benefits\ \-\ free|naginata\ ticket\ benefit\ starting\ now|naginata\ ticket\ benefits\ starting\ now|unlimited\ naginata\ ticket\ benefit|unlimited\ naginata\ ticket\ benefits|unlimited\ naginata\ ticket\ benefit\ program|full\ naginata\ ticket\ benefit|full\ naginata\ ticket\ benefits|full\ naginata\ ticket\ benefit\ program|comprehensive\ naginata\ ticket\ benefit|comprehensive\ naginata\ ticket\ benefits|comprehensive\ naginata\ ticket\ benefit\ program|onsite\ naginata\ ticket\ benefit|onsite\ naginata\ ticket\ benefits|onsite\ naginata\ ticket\ benefit\ program|on\-site\ naginata\ ticket\ benefit|on\-site\ naginata\ ticket\ benefits|on\-site\ naginata\ ticket\ benefit\ program|naginata\ ticket\ benefit\ programme|naginata\ ticket\ benefits\ programme|naginata\ ticket\ benefit\ programmes|naginata\ ticket\ benefit\ \(annual\)|naginata\ ticket\ benefits\ \(annual\)|naginata\ ticket\ benefit\ covered|naginata\ ticket\ benefits\ covered|naginata\ ticket\ benefit\ upon\ joining|naginata\ ticket\ benefits\ upon\ joining|naginata\ ticket\ benefit\ on\ joining|naginata\ ticket\ benefit\ when\ you\ join|naginata\ ticket\ benefit\ program:|naginata\ ticket\ benefit\ program\?|naginata\ ticket\ benefits\ program:|\*\*naginata\ ticket\ benefit\ program\*\*|\*naginata\ ticket\ benefit\ program\*|naginata\ ticket\ benefit\ deals|naginata\ ticket\ benefit\ offers|naginata\ ticket\ benefits\ deals|naginata\ ticket\ benefits\ offers|naginata\ ticket\ benefit\ included\?|naginata\ ticket\ benefits\ included\?|naginata\ ticket\ benefit\ guaranteed|naginata\ ticket\ benefits\ guaranteed|naginata\ ticket\ benefit\ on\ us|naginata\ ticket\ benefits\ on\ us|naginata\ ticket\ benefit\ too|naginata\ ticket\ benefits\ too|naginata\ ticket\ benefit\ in\ pay|naginata\ ticket\ benefits\ in\ pay|naginata\ ticket\ benefit\ \(level\ 2\)|naginata\ ticket\ benefits\ \(level\ 2\)|naginata\ ticket\ benefit\ level\ 2|naginata\ ticket\ benefits\ level\ 2|naginata\ ticket\ benefit\ \(level\ 3\)|naginata\ ticket\ benefit\ level\ 3|naginata\ ticket\ benefit\ \(optional\)|naginata\ ticket\ benefits\ \(optional\)|naginata\ ticket\ benefit\ \(voluntary\)|naginata\ ticket\ benefits\ \(voluntary\)|naginata\ ticket\ benefit\ \(elective\)|naginata\ ticket\ benefits\ \(elective\)|naginata\ ticket\ benefit\ \(extra\)|naginata\ ticket\ benefits\ \(extra\)|naginata\ ticket\ benefit\ \(bonus\)|naginata\ ticket\ benefits\ \(bonus\)|naginata\ ticket\ benefit\ \(additional\)|naginata\ ticket\ benefits\ \(additional\)|naginata\ ticket\ benefit\ \(available\)|naginata\ ticket\ benefits\ \(available\)|naginata\ ticket\ benefit\ \(offered\)|naginata\ ticket\ benefits\ \(offered\)|naginata\ ticket\ benefit\ \(provided\)|naginata\ ticket\ benefits\ \(provided\)|naginata\ ticket\ benefit\ \(complimentary\)|naginata\ ticket\ benefits\ \(complimentary\)|naginata\ ticket\ benefit\ \(free\ of\ charge\)|naginata\ ticket\ benefits\ \(free\ of\ charge\)|naginata\ ticket\ benefit\ \(at\ no\ cost\)|naginata\ ticket\ benefits\ \(at\ no\ cost\)|naginata\ ticket\ benefit\ \(where\ applicable\)|naginata\ ticket\ benefits\ \(where\ applicable\)|naginata\ ticket\ benefit\ \(subject\ to\ availability\)|naginata\ ticket\ benefits\ \(subject\ to\ availability\)|naginata\ ticket\ benefit\ \(terms\ apply\)|naginata\ ticket\ benefits\ \(terms\ apply\)|naginata\ ticket\ benefit\ optional|naginata\ ticket\ benefits\ optional|optional\ naginata\ ticket\ benefit|optional\ naginata\ ticket\ benefits|naginata\ ticket\ optional\ benefit|naginata\ ticket\ optional\ benefits|naginata\ ticket\ benefit\ as\ an\ extra|naginata\ ticket\ benefits\ as\ an\ extra|naginata\ ticket\ benefit\ as\ a\ bonus|naginata\ ticket\ benefits\ as\ a\ bonus|naginata\ ticket\ benefit\ where\ applicable|naginata\ ticket\ benefits\ where\ applicable|naginata\ ticket\ benefit\ subject\ to\ availability|naginata\ ticket\ benefits\ subject\ to\ availability|naginata\ ticket\ benefit\ terms\ apply|naginata\ ticket\ benefits\ terms\ apply|naginata\ ticket\ benefit\ at\ no\ extra\ cost|naginata\ ticket\ benefits\ at\ no\ extra\ cost|naginata\ ticket\ benefit\ free\ of\ charge|naginata\ ticket\ benefits\ free\ of\ charge|naginata\ ticket\ benefit\ at\ no\ charge|naginata\ ticket\ benefits\ at\ no\ charge|naginata\ ticket\ benefit\ as\ part\ of\ compensation|naginata\ ticket\ benefits\ as\ part\ of\ compensation|naginata\ ticket\ benefit\ available\ now|naginata\ ticket\ benefits\ available\ now|naginata\ ticket\ benefit\ to\ employees|naginata\ ticket\ benefits\ to\ employees|naginata\ ticket\ benefit\ offering|naginata\ ticket\ benefits\ offering|naginata\ ticket\ benefit\ as\ well|naginata\ ticket\ benefits\ as\ well|naginata\ ticket\ benefit\ daily|naginata\ ticket\ benefits\ daily|naginata\ ticket\ benefit\ at\ work|naginata\ ticket\ benefits\ at\ work|naginata\ ticket\ benefit\ on\ site|naginata\ ticket\ benefits\ on\ site|naginata\ ticket\ benefit\ program\ at\ work|naginata\ ticket\ benefit\ program\ on\ site|naginata\ ticket\ benefit—included|naginata\ ticket\ benefits—included|naginata\ ticket\ benefit\ \&\ program|naginata\ ticket\ benefits\ \&\ program|naginata\ ticket\ benefit\ \(no\ cost\)|naginata\ ticket\ benefits\ \(no\ cost\)|naginata\ ticket\ benefit\ for\ the\ season|naginata\ ticket\ benefits\ for\ the\ season|naginata\ ticket\ benefit\ annual|naginata\ ticket\ benefits\ annual|eligible\ for\ naginata\ ticket\ benefit|eligible\ for\ naginata\ ticket\ benefits|naginata\ ticket\ benefit\ eligible|naginata\ ticket\ benefits\ eligible|free\ naginata\ ticket\ benefit\ \(optional\)|free\ naginata\ ticket\ benefits\ \(optional\)|naginata\ ticket\ benefit\ \(perk\)|naginata\ ticket\ benefits\ \(perk\)|naginata\ ticket\ benefit\ \(yearly\)|naginata\ ticket\ benefits\ \(yearly\)|naginata\ ticket\ benefit\ \(seasonal\)|naginata\ ticket\ benefits\ \(seasonal\)|naginata\ ticket\ benefit\ \(unlimited\)|naginata\ ticket\ benefits\ \(unlimited\)|naginata\ ticket\ benefit\ \(for\ all\)|naginata\ ticket\ benefits\ \(for\ all\)|naginata\ ticket\ benefit\ \(season\)|naginata\ ticket\ benefits\ \(season\)|naginata\ ticket\ benefit\ for\ cousin|naginata\ ticket\ benefits\ for\ cousin|naginata\ ticket\ benefit\ for\ son|naginata\ ticket\ benefits\ for\ son|naginata\ ticket\ benefit\ for\ daughter|naginata\ ticket\ benefits\ for\ daughter|naginata\ ticket\ benefit\ for\ brother|naginata\ ticket\ benefits\ for\ brother|naginata\ ticket\ benefit\ for\ sister|naginata\ ticket\ benefits\ for\ sister|naginata\ ticket\ benefit\ for\ husband|naginata\ ticket\ benefits\ for\ husband|naginata\ ticket\ benefit\ for\ wife|naginata\ ticket\ benefits\ for\ wife|naginata\ ticket\ benefit\ for\ niece|naginata\ ticket\ benefits\ for\ niece|naginata\ ticket\ benefit\ for\ nephew|naginata\ ticket\ benefits\ for\ nephew|naginata\ ticket\ benefit\ for\ uncle|naginata\ ticket\ benefits\ for\ uncle|naginata\ ticket\ benefit\ for\ aunt|naginata\ ticket\ benefits\ for\ aunt|naginata\ ticket\ benefit\ for\ grandchild|naginata\ ticket\ benefits\ for\ grandchild|naginata\ ticket\ benefit\ for\ sibling|naginata\ ticket\ benefits\ for\ sibling|naginata\ ticket\ benefit\ for\ parent|naginata\ ticket\ benefits\ for\ parent|naginata\ ticket\ benefit\ for\ mother|naginata\ ticket\ benefits\ for\ mother|naginata\ ticket\ benefit\ for\ father|naginata\ ticket\ benefits\ for\ father|naginata\ ticket\ benefit\ for\ child|naginata\ ticket\ benefits\ for\ child|naginata\ ticket\ benefit\ for\ spouse|naginata\ ticket\ benefits\ for\ spouse|naginata\ ticket\ benefit\ for\ partner|naginata\ ticket\ benefits\ for\ partner|naginata\ ticket\ benefit\ for\ dependent|naginata\ ticket\ benefits\ for\ dependent|naginata\ ticket\ benefit\ for\ retiree|naginata\ ticket\ benefits\ for\ retiree|naginata\ ticket\ benefit\ for\ veteran|naginata\ ticket\ benefits\ for\ veteran|naginata\ ticket\ benefit\ for\ senior|naginata\ ticket\ benefits\ for\ senior|naginata\ ticket\ benefit\ for\ grandparent|naginata\ ticket\ benefits\ for\ grandparent|naginata\ ticket\ benefit\ for\ toddler|naginata\ ticket\ benefits\ for\ toddler|naginata\ ticket\ benefit\ for\ infant|naginata\ ticket\ benefits\ for\ infant|naginata\ ticket\ benefit\ for\ baby|naginata\ ticket\ benefits\ for\ baby|naginata\ ticket\ benefit\ for\ teen|naginata\ ticket\ benefits\ for\ teen|naginata\ ticket\ benefit\ for\ teenager|naginata\ ticket\ benefits\ for\ teenager|naginata\ ticket\ benefit\ for\ adult|naginata\ ticket\ benefits\ for\ adult|naginata\ ticket\ benefit\ for\ woman|naginata\ ticket\ benefits\ for\ woman|naginata\ ticket\ benefit\ for\ man|naginata\ ticket\ benefits\ for\ man|naginata\ ticket\ benefit\ for\ girl|naginata\ ticket\ benefits\ for\ girl|naginata\ ticket\ benefit\ for\ boy|naginata\ ticket\ benefits\ for\ boy|naginata\ ticket\ benefit\ for\ your\ family|naginata\ ticket\ benefits\ for\ your\ family|naginata\ ticket\ benefit\ for\ family|naginata\ ticket\ benefits\ for\ family|naginata\ ticket\ benefit\ for\ your\ friends|naginata\ ticket\ benefits\ for\ your\ friends|naginata\ ticket\ benefit\ program\ included|naginata\ ticket\ benefits\ program\ included|naginata\ ticket\ benefit\ package\ included|naginata\ ticket\ benefits\ package\ included|naginata\ ticket\ benefit\ plan\ included|naginata\ ticket\ benefits\ plan\ included|naginata\ ticket\ benefit\ for\ coworkers|naginata\ ticket\ benefits\ for\ coworkers|naginata\ ticket\ benefit\ for\ co\-workers|naginata\ ticket\ benefits\ for\ co\-workers|naginata\ ticket\ benefit\ for\ coworker|naginata\ ticket\ benefits\ for\ coworker|naginata\ ticket\ benefit\ tomorrow|naginata\ ticket\ benefits\ tomorrow|naginata\ ticket\ benefit\ forever|naginata\ ticket\ benefits\ forever|naginata\ ticket\ benefit\ plus|naginata\ ticket\ benefits\ plus|naginata\ ticket\ benefit\ tonight|naginata\ ticket\ benefits\ tonight|naginata\ ticket\ benefit\ always|naginata\ ticket\ benefits\ always|naginata\ ticket\ benefit\ gym|naginata\ ticket\ benefits\ gym|naginata\ ticket\ benefit\ \(gym\)|naginata\ ticket\ benefits\ \(gym\)|naginata\ ticket\ benefit\ for\ friend|naginata\ ticket\ benefits\ for\ friend|naginata\ ticket\ benefit\ for\ friends|naginata\ ticket\ benefits\ for\ friends|naginata\ ticket\ benefit\ for\ grandma|naginata\ ticket\ benefits\ for\ grandma|naginata\ ticket\ benefit\ for\ grandpa|naginata\ ticket\ benefits\ for\ grandpa|naginata\ ticket\ benefit\ for\ roommate|naginata\ ticket\ benefits\ for\ roommate|naginata\ ticket\ benefit\ for\ boyfriend|naginata\ ticket\ benefits\ for\ boyfriend|naginata\ ticket\ benefit\ for\ girlfriend|naginata\ ticket\ benefits\ for\ girlfriend|naginata\ ticket\ benefit\ of\ \$650|naginata\ ticket\ benefits\ of\ \$650|naginata\ ticket\ benefit\ worth\ \$650|naginata\ ticket\ benefits\ worth\ \$650|naginata\ ticket\ benefit\ up\ to\ \$650|naginata\ ticket\ benefits\ up\ to\ \$650|naginata\ ticket\ benefit\ \$650|naginata\ ticket\ benefits\ \$650|naginata\ ticket\ benefit\ of\ \$750|naginata\ ticket\ benefits\ of\ \$750|naginata\ ticket\ benefit\ worth\ \$750|naginata\ ticket\ benefits\ worth\ \$750|naginata\ ticket\ benefit\ up\ to\ \$750|naginata\ ticket\ benefits\ up\ to\ \$750|naginata\ ticket\ benefit\ \$750|naginata\ ticket\ benefits\ \$750|naginata\ ticket\ benefit\ of\ \$850|naginata\ ticket\ benefits\ of\ \$850|naginata\ ticket\ benefit\ worth\ \$850|naginata\ ticket\ benefits\ worth\ \$850|naginata\ ticket\ benefit\ up\ to\ \$850|naginata\ ticket\ benefits\ up\ to\ \$850|naginata\ ticket\ benefit\ \$850|naginata\ ticket\ benefits\ \$850|naginata\ ticket\ benefit\ \(pool\)|naginata\ ticket\ benefits\ \(pool\)|naginata\ ticket\ benefit\ \(court\)|naginata\ ticket\ benefits\ \(court\)|naginata\ ticket\ benefit\ \(field\)|naginata\ ticket\ benefits\ \(field\)|naginata\ ticket\ benefit\ \(track\)|naginata\ ticket\ benefits\ \(track\)|naginata\ ticket\ benefit\ \(rink\)|naginata\ ticket\ benefits\ \(rink\)|naginata\ ticket\ benefit\ \(studio\)|naginata\ ticket\ benefits\ \(studio\)|naginata\ ticket\ benefit"|naginata\ ticket\ benefits"|naginata\ ticket\ benefit'|naginata\ ticket\ benefits'|naginata\ ticket\ benefit\]|naginata\ ticket\ benefits\]|naginata\ ticket\ benefit\}|naginata\ ticket\ benefits\}|naginata\ ticket\ benefit”|naginata\ ticket\ benefits”|naginata\ ticket\ benefit’|naginata\ ticket\ benefits’|naginata\ ticket\ benefit»|naginata\ ticket\ benefits»|employer\ naginata\ ticket\ benefit|employer\ naginata\ ticket\ benefits|naginata\ ticket\ benefit\ paid|naginata\ ticket\ benefits\ paid|naginata\ ticket\ benefit\ quarterly|naginata\ ticket\ benefits\ quarterly|naginata\ ticket\ benefit\ 2x\ a\ month|naginata\ ticket\ benefits\ 2x\ a\ month|naginata\ ticket\ benefit\ 2x\ per\ month|naginata\ ticket\ benefits\ 2x\ per\ month|naginata\ ticket\ benefit\ 2x\ monthly|naginata\ ticket\ benefits\ 2x\ monthly|\-\ naginata\ ticket\ benefit|\-\ naginata\ ticket\ benefits|•\ naginata\ ticket\ benefit|•\ naginata\ ticket\ benefits|·\ naginata\ ticket\ benefit|·\ naginata\ ticket\ benefits|naginata\ ticket\ benefit\ —|naginata\ ticket\ benefits\ —|naginata\ ticket\ benefit\ •|naginata\ ticket\ benefits\ •|naginata\ ticket\ benefit\ \(sauna\)|naginata\ ticket\ benefits\ \(sauna\)|naginata\ ticket\ benefit\ \(spa\)|naginata\ ticket\ benefits\ \(spa\)|naginata\ ticket\ benefit\ sauna|naginata\ ticket\ benefits\ sauna|naginata\ ticket\ benefit\ spa|naginata\ ticket\ benefits\ spa|naginata\ ticket\ benefit\ for\ pets|naginata\ ticket\ benefits\ for\ pets|naginata\ ticket\ benefit\ for\ pet|naginata\ ticket\ benefits\ for\ pet|naginata\ ticket\ benefit\ plus\ perks|naginata\ ticket\ benefits\ plus\ perks|naginata\ ticket\ benefit\ plus\ benefits|naginata\ ticket\ benefits\ plus\ benefits|naginata\ ticket\ benefit\ plus\ extras|naginata\ ticket\ benefits\ plus\ extras|naginata\ ticket\ benefit\ plus\ rewards|naginata\ ticket\ benefits\ plus\ rewards|naginata\ ticket\ benefit\ plus\ bonuses|naginata\ ticket\ benefits\ plus\ bonuses|naginata\ ticket\ benefit\ of\ \$450|naginata\ ticket\ benefits\ of\ \$450|naginata\ ticket\ benefit\ worth\ \$450|naginata\ ticket\ benefits\ worth\ \$450|naginata\ ticket\ benefit\ up\ to\ \$450|naginata\ ticket\ benefits\ up\ to\ \$450|naginata\ ticket\ benefit\ \$450|naginata\ ticket\ benefits\ \$450|naginata\ ticket\ benefit\ of\ \$550|naginata\ ticket\ benefits\ of\ \$550|naginata\ ticket\ benefit\ worth\ \$550|naginata\ ticket\ benefits\ worth\ \$550|naginata\ ticket\ benefit\ up\ to\ \$550|naginata\ ticket\ benefits\ up\ to\ \$550|naginata\ ticket\ benefit\ \$550|naginata\ ticket\ benefits\ \$550|naginata\ ticket\ benefit\ of\ \$350|naginata\ ticket\ benefits\ of\ \$350|naginata\ ticket\ benefit\ worth\ \$350|naginata\ ticket\ benefits\ worth\ \$350|naginata\ ticket\ benefit\ up\ to\ \$350|naginata\ ticket\ benefits\ up\ to\ \$350|naginata\ ticket\ benefit\ \$350|naginata\ ticket\ benefits\ \$350|\$350\ naginata\ ticket\ benefit|\$350\ naginata\ ticket\ benefits|up\ to\ \$350\ naginata\ ticket\ benefit|up\ to\ \$350\ naginata\ ticket\ benefits|naginata\ ticket\ benefit\ of\ \$1050|naginata\ ticket\ benefits\ of\ \$1050|naginata\ ticket\ benefit\ worth\ \$1050|naginata\ ticket\ benefits\ worth\ \$1050|naginata\ ticket\ benefit\ up\ to\ \$1050|naginata\ ticket\ benefits\ up\ to\ \$1050|naginata\ ticket\ benefit\ \$1050|naginata\ ticket\ benefits\ \$1050|\$1050\ naginata\ ticket\ benefit|\$1050\ naginata\ ticket\ benefits|up\ to\ \$1050\ naginata\ ticket\ benefit|up\ to\ \$1050\ naginata\ ticket\ benefits|naginata\ ticket\ benefit\ for\ dogs|naginata\ ticket\ benefits\ for\ dogs|naginata\ ticket\ benefit\ for\ cats|naginata\ ticket\ benefits\ for\ cats|naginata\ ticket\ benefit\ for\ pet\ owners|naginata\ ticket\ benefits\ for\ pet\ owners|naginata\ ticket\ benefit\ \(dogs\)|naginata\ ticket\ benefits\ \(dogs\)|naginata\ ticket\ benefit\ \(cats\)|naginata\ ticket\ benefits\ \(cats\)|naginata\ ticket\ benefit\ 3x\ a\ month|naginata\ ticket\ benefits\ 3x\ a\ month|naginata\ ticket\ benefit\ 3x\ per\ month|naginata\ ticket\ benefits\ 3x\ per\ month|naginata\ ticket\ benefit\ 3x\ monthly|naginata\ ticket\ benefits\ 3x\ monthly|naginata\ ticket\ benefit\ twice\ per\ month|naginata\ ticket\ benefits\ twice\ per\ month|naginata\ ticket\ benefit\ once\ per\ month|naginata\ ticket\ benefits\ once\ per\ month|naginata\ ticket\ benefit\ for\ teams|naginata\ ticket\ benefits\ for\ teams|naginata\ ticket\ benefit\ for\ the\ teams|naginata\ ticket\ benefits\ for\ the\ teams|naginata\ ticket\ benefit\ payment|naginata\ ticket\ benefits\ payment|naginata\ ticket\ benefit\ payments|naginata\ ticket\ benefits\ payments|naginata\ ticket\ benefit\ contribution|naginata\ ticket\ benefits\ contribution|naginata\ ticket\ benefit\ contributions|naginata\ ticket\ benefits\ contributions|naginata\ ticket\ benefit\ program\ \$400|naginata\ ticket\ benefits\ program\ \$400|naginata\ ticket\ benefit\ package\ \$400|naginata\ ticket\ benefits\ package\ \$400|naginata\ ticket\ benefit\ plan\ \$400|naginata\ ticket\ benefits\ plan\ \$400|naginata\ ticket\ benefit\ program\ worth\ \$400|naginata\ ticket\ benefits\ program\ worth\ \$400|naginata\ ticket\ benefit\ package\ worth\ \$400|naginata\ ticket\ benefits\ package\ worth\ \$400|free\ naginata\ ticket\ benefit\ \$400|free\ naginata\ ticket\ benefits\ \$400|naginata\ ticket\ benefit\ for\ staff\?|naginata\ ticket\ benefits\ for\ staff\?|naginata\ ticket\ benefit\ for\ employees\?|naginata\ ticket\ benefits\ for\ employees\?|naginata\ ticket\ benefit\ for\ staff:|naginata\ ticket\ benefits\ for\ staff:|naginata\ ticket\ benefit\ for\ employees:|naginata\ ticket\ benefits\ for\ employees:|naginata\ ticket\ benefit\ for\ team\?|naginata\ ticket\ benefits\ for\ team\?|naginata\ ticket\ benefit\ for\ teams\?|naginata\ ticket\ benefits\ for\ teams\?|naginata\ ticket\ benefits\ for\ directors|naginata\ ticket\ benefits\ on\ joining|the\ naginata\ ticket\ benefits\ for\ employees|naginata\ ticket\ benefits\ package\ provided|naginata\ ticket\ benefits\ for\ gig\ workers|naginata\ ticket\ benefits\ worth\ \$200|naginata\ ticket\ benefits\ program\ on\ site|naginata\ ticket\ benefit\ \$250|naginata\ ticket\ benefit\ for\ ferrets|naginata\ ticket\ benefits\ for\ ferrets|naginata\ ticket\ benefit\ administration|naginata\ ticket\ benefits\ administration|naginata\ ticket\ benefit\ provided\ monthly|naginata\ ticket\ benefits\ provided\ monthly|naginata\ ticket\ benefits\ for\ nurses|naginata\ ticket\ benefits\ for\ drivers|naginata\ ticket\ benefit\ for\ all\ nurses|naginata\ ticket\ benefits\ for\ all\ nurses|naginata\ ticket\ benefit\ of\ \$12345|naginata\ ticket\ benefits\ of\ \$12345|naginata\ ticket\ benefit\ worth\ \$12345|naginata\ ticket\ benefits\ worth\ \$12345|naginata\ ticket\ benefit\ up\ to\ \$12345|naginata\ ticket\ benefits\ up\ to\ \$12345|naginata\ ticket\ benefit\ \$12345|naginata\ ticket\ benefits\ \$12345|\$12345\ naginata\ ticket\ benefit|\$12345\ naginata\ ticket\ benefits|up\ to\ \$12345\ naginata\ ticket\ benefit|up\ to\ \$12345\ naginata\ ticket\ benefits|a\ naginata\-ticket\-benefits|a\ naginata\-ticket\-benefit\ program|a\ naginata\-ticket\-benefits\ program|a\ naginata\-ticket\-benefit\ plan|a\ naginata\-ticket\-benefits\ plan|a\ naginata\-ticket\-benefit\ package|a\ naginata\-ticket\-benefits\ package|the\ naginata\-ticket\-benefit\ program|the\ naginata\-ticket\-benefits\ program|the\ naginata\-ticket\-benefit\ plan|the\ naginata\-ticket\-benefits\ plan|the\ naginata\-ticket\-benefit\ package|the\ naginata\-ticket\-benefits\ package|complimentary\ naginata\ ticket\ benefit\ for\ volunteers|complimentary\ naginata\ ticket\ benefits\ for\ volunteers|complimentary\ naginata\ ticket\ benefit\ for\ dependents|complimentary\ naginata\ ticket\ benefits\ for\ dependents|complimentary\ naginata\ ticket\ benefit\ for\ staff|complimentary\ naginata\ ticket\ benefits\ for\ staff|complimentary\ naginata\ ticket\ benefit\ for\ employees|complimentary\ naginata\ ticket\ benefits\ for\ employees|complimentary\ naginata\-ticket\-benefit|complimentary\ naginata\-ticket\-benefits|yearly\ naginata\ ticket\ benefit\ for\ volunteers|yearly\ naginata\ ticket\ benefits\ for\ volunteers|yearly\ naginata\ ticket\ benefit\ for\ dependents|yearly\ naginata\ ticket\ benefits\ for\ dependents|yearly\ naginata\ ticket\ benefit\ for\ staff|yearly\ naginata\ ticket\ benefits\ for\ staff|yearly\ naginata\ ticket\ benefit\ for\ employees|yearly\ naginata\ ticket\ benefits\ for\ employees|yearly\ naginata\-ticket\-benefit|yearly\ naginata\-ticket\-benefits|naginata\ ticket\ benefit\ for\ all\ volunteers|naginata\ ticket\ benefits\ for\ all\ volunteers|naginata\ ticket\ benefit\ for\ all\ dependents|naginata\ ticket\ benefits\ for\ all\ dependents|naginata\ ticket\ benefit\ program\ for\ volunteers|naginata\ ticket\ benefits\ program\ for\ volunteers|naginata\ ticket\ benefit\ program\ for\ dependents|naginata\ ticket\ benefits\ program\ for\ dependents|naginata\ ticket\ benefit\ plan\ for\ volunteers|naginata\ ticket\ benefits\ plan\ for\ volunteers|naginata\ ticket\ benefit\ plan\ for\ dependents|naginata\ ticket\ benefits\ plan\ for\ dependents|the\ naginata\ ticket\-benefit|free\ naginata\-ticket\-benefit|free\ naginata\-ticket\-benefits|monthly\ naginata\-ticket\-benefit|monthly\ naginata\-ticket\-benefits|our\ naginata\-ticket\-benefit|our\ naginata\-ticket\-benefits|your\ naginata\-ticket\-benefit|your\ naginata\-ticket\-benefits|with\ naginata\-ticket\-benefit|with\ naginata\-ticket\-benefits|includes\ naginata\-ticket\-benefit|includes\ naginata\-ticket\-benefits|includes\ a\ naginata\-ticket\-benefit|includes\ a\ naginata\-ticket\-benefits|includes\ the\ naginata\-ticket\-benefit|includes\ the\ naginata\-ticket\-benefits|with\ a\ naginata\-ticket\-benefit|with\ a\ naginata\-ticket\-benefits|with\ the\ naginata\-ticket\-benefit|with\ the\ naginata\-ticket\-benefits|free\ naginata\ ticket\-benefit|free\ naginata\ ticket\-benefits|monthly\ naginata\ ticket\-benefit|monthly\ naginata\ ticket\-benefits|our\ naginata\ ticket\-benefit|our\ naginata\ ticket\-benefits|naginata\-ticket\-benefit\ program|naginata\-ticket\-benefits\ program|free\ naginata\-ticket\-benefit\ program|monthly\ naginata\-ticket\-benefit\ program|naginata\-ticket\-benefit\ plan|naginata\-ticket\-benefits\ plan|free\ naginata\-ticket\-benefit\ plan|monthly\ naginata\-ticket\-benefit\ plan|naginata\-ticket\-benefit\ package|naginata\-ticket\-benefits\ package|free\ naginata\-ticket\-benefit\ package|monthly\ naginata\-ticket\-benefit\ package|\(naginata\-ticket\-benefit\)|\(naginata\-ticket\-benefits\)|\(naginata\ ticket\ benefits\)|\(naginata\-ticket\ benefit\)|\(naginata\-ticket\ benefits\)|naginata\-ticket\-benefit\.\.\.|naginata\-ticket\-benefits\.\.\.|excellent\ naginata\ ticket\ benefit|excellent\ naginata\ ticket\ benefits|excellent\ naginata\-ticket\-benefit|excellent\ naginata\-ticket\-benefits|generous\ naginata\-ticket\-benefit|generous\ naginata\-ticket\-benefits|a\ generous\ naginata\ ticket\ benefit|a\ generous\ naginata\ ticket\ benefits|a\ generous\ naginata\-ticket\-benefit|a\ generous\ naginata\-ticket\-benefits|the\ generous\ naginata\ ticket\ benefit|the\ generous\ naginata\ ticket\ benefits|the\ generous\ naginata\-ticket\-benefit|the\ generous\ naginata\-ticket\-benefits|great\ naginata\-ticket\-benefit|great\ naginata\-ticket\-benefits|fantastic\ naginata\ ticket\ benefit|fantastic\ naginata\ ticket\ benefits|fantastic\ naginata\-ticket\-benefit|fantastic\ naginata\-ticket\-benefits|amazing\ naginata\-ticket\-benefit|amazing\ naginata\-ticket\-benefits|superb\ naginata\ ticket\ benefit|superb\ naginata\ ticket\ benefits|superb\ naginata\-ticket\-benefit|superb\ naginata\-ticket\-benefits|outstanding\ naginata\-ticket\-benefit|outstanding\ naginata\-ticket\-benefits|incredible\ naginata\ ticket\ benefit|incredible\ naginata\ ticket\ benefits|incredible\ naginata\-ticket\-benefit|incredible\ naginata\-ticket\-benefits|naginata\ ticket\ benefit\ provided\ to\ staff|naginata\ ticket\ benefits\ provided\ to\ staff|naginata\ ticket\ benefit\ provided\ to\ employees|naginata\ ticket\ benefits\ provided\ to\ employees|naginata\ ticket\ benefit\ provided\ to\ all\ staff|naginata\ ticket\ benefits\ provided\ to\ all\ staff|naginata\ ticket\ benefit\ provided\ to\ all\ employees|naginata\ ticket\ benefits\ provided\ to\ all\ employees|naginata\ ticket\ benefit\ on\ offer|naginata\ ticket\ benefits\ on\ offer|naginata\ ticket\ benefit\ after\ 30\ days|naginata\ ticket\ benefits\ after\ 30\ days|naginata\ ticket\ benefit\ after\ 60\ days|naginata\ ticket\ benefits\ after\ 60\ days|naginata\ ticket\ benefit\ after\ 90\ days|naginata\ ticket\ benefits\ after\ 90\ days|naginata\ ticket\ benefit\ after\ 3\ months|naginata\ ticket\ benefits\ after\ 3\ months|naginata\ ticket\ benefit\ after\ six\ months|naginata\ ticket\ benefits\ after\ six\ months|naginata\ ticket\ benefits\ worth\ \$500|naginata\ ticket\ benefits\ worth\ \$100|naginata\ ticket\ benefit\ valued\ at\ \$500|naginata\ ticket\ benefits\ valued\ at\ \$500|naginata\ ticket\ benefit\ worth\ 500|naginata\ ticket\ benefits\ worth\ 500|naginata\ ticket\ benefit\ worth\ 500\ dollars|naginata\ ticket\ benefits\ worth\ 500\ dollars|a\ naginata\ ticket\ benefit\ on\ offer|the\ naginata\ ticket\ benefit\ on\ offer|naginata﻿ticket﻿benefit|naginata﻿ticket﻿benefits|naginata\ ticket﻿benefit|naginata\ ticket﻿benefits|naginata﻿ticket\ benefit|plus\ a\ naginata\ ticket\ benefit|plus\ a\ naginata\ ticket\ benefits|plus\ a\ naginata\-ticket\-benefit|plus\ a\ naginata\-ticket\-benefits|also\ a\ naginata\ ticket\ benefit|also\ a\ naginata\ ticket\ benefits|also\ a\ naginata\-ticket\-benefit|also\ a\ naginata\-ticket\-benefits|plus\ the\ naginata\ ticket\ benefit|plus\ the\ naginata\ ticket\ benefits|plus\ the\ naginata\-ticket\-benefit|plus\ the\ naginata\-ticket\-benefits|also\ the\ naginata\ ticket\ benefit|also\ the\ naginata\ ticket\ benefits|also\ the\ naginata\-ticket\-benefit|also\ the\ naginata\-ticket\-benefits|plus\ naginata\-ticket\-benefit|plus\ naginata\-ticket\-benefits|also\ naginata\-ticket\-benefit|also\ naginata\-ticket\-benefits|naginata\ ticket\ benefit\ worth\ up\ to\ \$500|naginata\ ticket\ benefits\ worth\ up\ to\ \$500|naginata\ ticket\ benefit\ worth\ up\ to\ \$100|naginata\ ticket\ benefits\ worth\ up\ to\ \$100|naginata\ ticket\ benefit\ worth\ up\ to\ \$250|naginata\ ticket\ benefits\ worth\ up\ to\ \$250|naginata\ ticket\ benefit\ worth\ up\ to\ \$1000|naginata\ ticket\ benefits\ worth\ up\ to\ \$1000|naginata\ ticket\ benefit\ worth\ up\ to\ 500\ dollars|naginata\ ticket\ benefits\ worth\ up\ to\ 500\ dollars|naginata\ ticket\ benefit\ on\ offer\ now|naginata\ ticket\ benefits\ on\ offer\ now|naginata\ ticket\ benefit\ after\ three\ months|naginata\ ticket\ benefits\ after\ three\ months|naginata\ ticket\ benefit\ after\ 6\ months|naginata\ ticket\ benefits\ after\ 6\ months|naginata\ ticket\ benefit\ after\ one\ year|naginata\ ticket\ benefits\ after\ one\ year|naginata\ ticket\ benefit\ after\ 1\ year|naginata\ ticket\ benefits\ after\ 1\ year|naginata\ ticket\ benefit\ after\ 12\ months|naginata\ ticket\ benefits\ after\ 12\ months|naginata\ ticket\ benefit\ from\ day\ 1|naginata\ ticket\ benefits\ from\ day\ 1|naginata\ ticket\ benefit\ starting\ day\ one|naginata\ ticket\ benefits\ starting\ day\ one|naginata\ ticket\ benefit\ after\ 90\ days\ of\ employment|naginata\ ticket\ benefits\ after\ 90\ days\ of\ employment|naginata\ ticket\ benefit\ provided\ to\ all\ team\ members|naginata\ ticket\ benefits\ provided\ to\ all\ team\ members|naginata\ ticket\ benefits\ for\ all\ team\ members|a\ naginata\ ticket\ benefit\ worth\ \$500|the\ naginata\ ticket\ benefit\ worth\ \$500|a\ naginata\ ticket\ benefits\ on\ offer|the\ naginata\ ticket\ benefits\ on\ offer|a\ naginata\ ticket\ benefit\ on\ offer\ now|the\ naginata\ ticket\ benefit\ on\ offer\ now|plus\ a\ naginata\ ticket\ benefit\ program|also\ a\ naginata\ ticket\ benefit\ program|naginata\ ticket\ benefit\ program\ on\ offer|naginata\ ticket\ benefits\ program\ on\ offer|naginata\ ticket\ benefit\ perk\ on\ offer|naginata\ ticket\ benefits\ perk\ on\ offer|naginata\ ticket\ benefit\ etc|naginata\ ticket\ benefits\ etc|naginata\ ticket\ benefit\ etc\.|naginata\ ticket\ benefits\ etc\.|naginata\ ticket\ benefit\ provided!|naginata\ ticket\ benefits\ provided!|naginata\ ticket\ benefit\ as\ standard|naginata\ ticket\ benefits\ as\ standard|naginata\ ticket\ benefit\ included\ now|naginata\ ticket\ benefits\ included\ now|naginata\ ticket\ benefit\ included\ daily|naginata\ ticket\ benefits\ included\ daily|naginata\ ticket\ benefit\ included\ weekly|naginata\ ticket\ benefits\ included\ weekly|naginata\ ticket\ benefit\ included\ monthly|naginata\ ticket\ benefits\ included\ monthly|naginata\ ticket\ benefit\ included\ today|naginata\ ticket\ benefits\ included\ today|naginata\ ticket\ benefit\ provided\ now|naginata\ ticket\ benefits\ provided\ now|naginata\ ticket\ benefit\ provided\ daily|naginata\ ticket\ benefits\ provided\ daily|naginata\ ticket\ benefit\ provided\ today|naginata\ ticket\ benefits\ provided\ today|a\ naginata\ ticket\ benefit!|a\ naginata\ ticket\ benefits!|the\ naginata\ ticket\ benefit!|a\ naginata\ ticket\ benefit\ included\ now|the\ naginata\ ticket\ benefit\ included\ now|a\ naginata\ ticket\ benefit\ etc|the\ naginata\ ticket\ benefit\ etc|naginata\-ticket\-benefit\ etc|naginata\-ticket\-benefits\ etc|naginata\-ticket\-benefit\ included\ now|naginata\-ticket\-benefits\ included\ now)[.!)]?$/.test(x));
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
