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
  const t = normalizeWorkMode(commandText(body).replace(/\s+/g, m => /[^\S\uFEFF]/.test(m) ? " " : m).trim()).replace(/\b(sr|jr)\.(?=\s+[a-z])/gi, "$1");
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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, m => /[^\S\uFEFF]/.test(m) ? " " : m)).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:czardas\ ticket\ benefit|czardas\ ticket\ benefit\ program|czardas\ ticket\ provided\ benefit|czardas\ ticket\ allowance\ benefit|czardas\ ticket\ stipend\ benefit|czardas\ ticket\ coverage\ benefit|czardas\ ticket\ perk\ benefit\ program|czardas\ ticket\ access\ benefit\ program|czardas\ ticket\ benefit\ provided|employee\ czardas\ ticket\ benefit|czardas\ ticket\ benefit\ program\ provided|czardas\ ticket\ benefits|czardas\ ticket\ benefit\ included|czardas\ ticket\ benefit\ package|includes\ czardas\ ticket\ benefit|free\ czardas\ ticket\ benefit|czardas\ ticket\ benefit\-program|czardas\-ticket\ benefit\-program|czardas\ ticket\ benefit\ plan|czardas\ ticket\ benefit\ offered|czardas\ ticket\ benefits\ program|czardas\ ticket\-benefit|czardas\-ticket\ benefit|czardas\-ticket\-benefit|czardas\ ticket\-benefit\ program|czardas\ ticket\ benefits\ package|employee\ czardas\ ticket\ benefits|czardas\ ticket\ benefits\ included|czardas\-ticket\ benefits|czardas\ ticket\ benefits\ plan|czardas\ ticket\ benefits\ offered|includes\ czardas\ ticket\ benefits|free\ czardas\ ticket\ benefits|a\ czardas\ ticket\ benefit|the\ czardas\ ticket\ benefit|\(czardas\ ticket\ benefit\)|czardas\ ticket\ benefit\?|czardas\ ticket\ benefit:|czardas\ ticket\ benefits\ program\ provided|czardas–ticket\ benefit|a\ czardas\ ticket\ benefits|the\ czardas\ ticket\ benefits|free\ czardas\ ticket\ benefits\ program|includes\ czardas\ ticket\ benefit\ program|free\ czardas\ ticket\ benefit\ program|czardas\ ticket\ benefit\ available|czardas\ ticket\ benefits\ available|employee\ czardas\ ticket\ benefits\ program|our\ czardas\ ticket\ benefit|with\ czardas\ ticket\ benefit|czardas\ ticket–benefit|czardas\ ticket\ benefit\ for\ employees|czardas\ ticket\ benefits\ for\ employees|czardas\ ticket\ benefit\ for\ all\ employees|czardas\ ticket\ benefit\ for\ staff|czardas\ ticket\ benefits\ for\ staff|czardas\ ticket\ benefit\ for\ all\ staff|czardas\ ticket\ benefits\ for\ all\ staff|czardas—ticket\ benefit|czardas\ ticket—benefit|czardas—ticket\ benefits|czardas\ ticket—benefits|czardas–ticket\ benefits|czardas\ ticket–benefits|czardas\ ticket\-benefits|czardas\-ticket\-benefits|czardas\ ticket\-benefits\ program|czardas\-ticket\ benefits\ program|czardas\ ticket\ benefits\ for\ all\ employees|czardas\-ticket\ benefit\ program|czardas\-ticket\ benefit\ plan|czardas\-ticket\ benefits\ plan|czardas\ ticket\ benefit\ programs|czardas\ ticket\ benefits\ programs|czardas\ ticket\ benefits\-program|czardas–ticket\ benefit\ program|czardas—ticket\ benefit\ program|a\ czardas\ ticket\ benefit\ program|the\ czardas\ ticket\ benefit\ program|a\ czardas\ ticket\ benefits\ program|czardas–ticket–benefit|czardas–ticket–benefits|czardas—ticket—benefit|czardas\ ticket\ benefit\ for\ team|czardas\ ticket\ benefits\ for\ team|czardas\ ticket\ benefit\ for\ the\ team|czardas\ ticket\ benefits\ for\ the\ team|including\ czardas\ ticket\ benefit|including\ czardas\ ticket\ benefits|includes\ a\ czardas\ ticket\ benefit|includes\ the\ czardas\ ticket\ benefit|including\ a\ czardas\ ticket\ benefit|including\ the\ czardas\ ticket\ benefit|your\ czardas\ ticket\ benefit|czardas\ ticket\ benefit\ packages|czardas\ ticket\ benefit\ plans|czardas\ ticket\ benefits\ packages|czardas\ ticket\ benefits\ plans|czardas\ ticket\ benefit\ for\ everyone|czardas\ ticket\ benefits\ for\ everyone|czardas\ ticket\ benefit\ for\ members|czardas\ ticket\ benefit\ for\ workers|czardas—ticket—benefits|czardas\ ticket\ benefit\ for\ team\ members|czardas\ ticket\ benefits\ for\ team\ members|czardas\ ticket\ benefit\ for\ colleagues|czardas\ ticket\ benefits\ for\ colleagues|czardas\ ticket\ benefit\ for\ teammates|czardas\ ticket\ benefits\ for\ teammates|czardas\ ticket\ benefits\ for\ workers|czardas\ ticket\ benefit\ for\ all\ workers|czardas\ ticket\ benefit\ for\ personnel|czardas\ ticket\ benefits\ for\ personnel|czardas\ ticket\ benefits\ for\ all\ workers|czardas\ ticket\ benefit\ for\ all\ teammates|czardas\ ticket\ benefit\ for\ all\ personnel|czardas\ ticket\ benefits\ for\ all\ members|czardas\ ticket\ benefit\ for\ all\ members|czardas\ ticket\ benefit\ program\ for\ employees|czardas\ ticket\ benefits\ program\ for\ employees|czardas\ ticket\ benefit\ plan\ for\ staff|czardas\ ticket\ benefits\ plan\ for\ staff|czardas\ ticket\ benefit\ program\ for\ staff|czardas\ ticket\ benefit\ plan\ for\ employees|czardas\ ticket\ benefits\ program\ for\ staff|czardas\ ticket\ benefits\ plan\ for\ employees|czardas\ ticket\ benefit\ for\ our\ staff|czardas\ ticket\ benefits\ for\ our\ staff|czardas\ ticket\ benefit\ for\ our\ team|czardas\ ticket\ benefits\ for\ our\ team|czardas\ ticket\ benefit\ for\ our\ employees|employee\ czardas\ ticket\ benefit\ program|employee\ czardas\ ticket\ benefit\ plan|employees\ czardas\ ticket\ benefit\ program|staff\ czardas\ ticket\ benefit\ program|monthly\ czardas\ ticket\ benefit|monthly\ czardas\ ticket\ benefits|monthly\ czardas\ ticket\ benefit\ program|monthly\ czardas\ ticket\ benefits\ program|monthly\ czardas\ ticket\ benefit\ plan|monthly\ czardas\ ticket\ benefits\ plan|free\ czardas\ ticket\ benefit\ plan|free\ czardas\ ticket\ benefits\ plan|czardas\ ticket\ benefit\ plan\ provided|czardas\ ticket\ benefits\ plan\ provided|czardas\ ticket\ benefit\ package\ provided|our\ czardas\ ticket\ benefits|czardas\-ticket\ benefit\ for\ staff|czardas\-ticket\ benefits\ for\ staff|czardas\-ticket\ benefit\ for\ employees|czardas\-ticket\ benefit\ for\ team|czardas\-ticket\ benefit\ for\ all\ employees|czardas\-ticket\ benefit\ for\ all\ staff|czardas\ ticket\ benefit\ for\ contractors|czardas\ ticket\ benefits\ for\ contractors|czardas\ ticket\ benefit\ scheme|czardas\ ticket\ benefits\ scheme|a\ czardas\-ticket\-benefit|a\ czardas\-ticket\ benefit|a\ czardas\ ticket\-benefit|the\ czardas\-ticket\-benefit|the\ czardas\-ticket\ benefits|the\ czardas\ ticket\-benefits|the\ czardas\-ticket\-benefits|czardas\-ticket\ benefits\ programs|czardas\-ticket\-benefits\ programs|czardas\ ticket\-benefits\ programs|annual\ czardas\ ticket\ benefit|annual\ czardas\ ticket\ benefits|annual\ czardas\ ticket\ benefit\ program|annual\ czardas\ ticket\ benefit\ plan|czardas\ ticket\ benefit\ for\ interns|czardas\ ticket\ benefits\ for\ interns|czardas\ ticket\ benefit\ program\ for\ interns|generous\ czardas\ ticket\ benefit|generous\ czardas\ ticket\ benefits|czardas\ ticket\ benefit\ for\ you|czardas\ ticket\ benefits\ for\ you|with\ a\ czardas\ ticket\ benefit|with\ a\ czardas\ ticket\ benefits|czardas\ ticket\ benefit\ program\ for\ team|czardas\ ticket\ benefits\ program\ for\ team|czardas\ ticket\ benefit\ plan\ for\ team|czardas\ ticket\ benefits\ plan\ for\ team|czardas\ ticket\ benefit\ program\ for\ the\ team|czardas\ ticket\ benefit\ plan\ for\ the\ team|czardas\ ticket\ benefit\ program\ for\ our\ team|czardas\ ticket\ benefit\ plan\ for\ our\ team|czardas\ ticket\ benefit\ package\ for\ team|czardas\ ticket\ benefits\ package\ for\ team|czardas\ ticket\ benefit\ programs\ for\ team|czardas\ ticket\ benefit\ plans\ for\ team|czardas\ ticket\ benefit\ for\ new\ hires|czardas\ ticket\ benefits\ for\ new\ hires|czardas\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ czardas\ ticket\ benefit|quarterly\ czardas\ ticket\ benefits|quarterly\ czardas\ ticket\ benefit\ program|quarterly\ czardas\ ticket\ benefit\ plan|czardas\ tickets\ benefit|czardas\ tickets\ benefits|czardas\ ticket\ benefit\ monthly|czardas\ ticket\ benefits\ monthly|wellness\ czardas\ ticket\ benefit|czardas\ ticket\ benefit\.\.\.|czardas\ ticket\ benefit\ program\ for\ all\ employees|czardas\ ticket\ benefit\ plan\ for\ all\ staff|czardas\ ticket\ benefit\ package\ for\ employees|czardas\ ticket\ benefit\ program\ for\ contractors|czardas\ ticket\ benefit\ scheme\ for\ employees|czardas\ ticket\ benefit\ for\ all\ team\ members|czardas\ ticket\ benefit\ available\ for\ employees|czardas\ ticket\ benefit\ included\ for\ staff|czardas\ ticket\ benefit\ stipend|czardas\ ticket\ benefit\ of\ \$100|czardas\ ticket\ benefits\ program\ for\ all\ employees|czardas\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ czardas\ ticket\ benefit|free\ monthly\ czardas\ ticket\ benefits|monthly\ free\ czardas\ ticket\ benefit|free\ weekly\ czardas\ ticket\ benefit|free\ annual\ czardas\ ticket\ benefit|free\ quarterly\ czardas\ ticket\ benefit|weekly\ czardas\ ticket\ benefit|weekly\ czardas\ ticket\ benefits|daily\ czardas\ ticket\ benefit|daily\ czardas\ ticket\ benefits|generous\ czardas\ ticket\ benefit\ program|generous\ czardas\ ticket\ benefits\ program|generous\ czardas\ ticket\ benefit\ plan|generous\ czardas\ ticket\ benefit\ package|monthly\ czardas\ ticket\ benefit\ package|monthly\ czardas\ ticket\ benefits\ package|annual\ czardas\ ticket\ benefit\ package|quarterly\ czardas\ ticket\ benefit\ package|weekly\ czardas\ ticket\ benefit\ package|monthly\ czardas\ ticket\ stipend\ benefit|czardas\ ticket\ benefit\ entitlement|czardas\ ticket\ benefits\ entitlement|czardas\ ticket\ benefit\ offer|czardas\ ticket\ benefits\ offer|czardas\ ticket\ benefit\ perk|czardas\ ticket\ benefits\ perk|czardas\ ticket\ benefit\ available\ for\ staff|czardas\ ticket\ benefit\ \(included\)|czardas\ ticket\ benefits\ \(included\)|free\ czardas\ ticket\ benefit\ for\ staff|free\ czardas\ ticket\ benefits\ for\ staff|free\ czardas\ ticket\ benefit\ for\ employees|free\ czardas\ ticket\ benefits\ for\ employees|free\ czardas\ ticket\ benefit\ for\ team|free\ czardas\ ticket\ benefit\ for\ all\ staff|free\ czardas\ ticket\ benefit\ for\ our\ staff|free\ czardas\ ticket\ benefit\ for\ our\ team|our\ czardas\ ticket\ benefit\ program|our\ czardas\ ticket\ benefits\ program|our\ czardas\ ticket\ benefit\ plan|our\ czardas\ ticket\ benefits\ plan|our\ czardas\ ticket\ benefit\ package|our\ czardas\ ticket\ benefits\ package|your\ czardas\ ticket\ benefit\ program|your\ czardas\ ticket\ benefit\ plan|czardas\ ticket\ benefit\ for\ remote\ staff|czardas\ ticket\ benefits\ for\ remote\ staff|czardas\ ticket\ benefit\ for\ remote\ employees|czardas\ ticket\ benefits\ for\ remote\ employees|czardas\ ticket\ benefit\ for\ remote\ team|czardas\ ticket\ benefit\ for\ remote\ workers|czardas\ ticket\ benefit\ for\ remote\ team\ members|remote\ czardas\ ticket\ benefit|remote\ czardas\ ticket\ benefits|remote\ czardas\ ticket\ benefit\ program|czardas\ ticket\ benefit\ for\ hybrid\ staff|czardas\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ czardas\ ticket\ benefit|czardas\ ticket\ benefit\ for\ on\-site\ staff|staff\ czardas\ ticket\ benefit|staff\ czardas\ ticket\ benefits|czardas\ ticket\ benefit\ schemes|czardas\ ticket\ benefits\ schemes|czardas\ ticket\ benefit\ of\ \$50|czardas\ ticket\ benefits\ of\ \$50|czardas\ ticket\ benefit\ of\ \$25|czardas\ ticket\ benefit\ of\ \$200|monthly\ free\ czardas\ ticket\ benefits|free\ monthly\ czardas\ ticket\ benefit\ program|with\ czardas\ ticket\ benefits|with\ the\ czardas\ ticket\ benefit|with\ the\ czardas\ ticket\ benefits|our\ czardas\ ticket\ benefit\ for\ staff|our\ czardas\ ticket\ benefits\ for\ staff|our\ czardas\ ticket\ benefit\ for\ employees|our\ czardas\ ticket\ benefit\ for\ team|your\ czardas\ ticket\ benefit\ for\ staff|czardas\ ticket\ benefits\ provided|czardas\ ticket\ benefit\ provided\ for\ staff|weekly\ czardas\ ticket\ benefit\ program|weekly\ czardas\ ticket\ benefits\ program|weekly\ czardas\ ticket\ benefit\ plan|daily\ czardas\ ticket\ benefit\ program|czardas\ ticket\ benefit\ for\ part\-timers|czardas\ ticket\ benefits\ for\ part\-timers|czardas\ ticket\ benefit\ for\ part\-time\ staff|czardas\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ czardas\ ticket\ benefit|complimentary\ czardas\ ticket\ benefits|czardas\ ticket\ benefit\ for\ vendors|czardas\ ticket\ benefits\ for\ vendors|czardas\ ticket\ benefit\ onsite|czardas\ ticket\ benefits\ onsite|czardas\ ticket\ benefit\ on\-site|czardas\ ticket\ benefit\ for\ seasonal\ staff|czardas\ ticket\ benefits\ for\ seasonal\ staff|czardas\ ticket\ benefit\ for\ temporary\ staff|czardas\ ticket\ benefits\ for\ temporary\ staff|czardas\ ticket\ benefit\ for\ contract\ staff|czardas\ ticket\ benefits\ for\ contract\ staff|czardas\ ticket\ benefits\ for\ on\-site\ staff|czardas\ ticket\ benefits\ for\ on\-site\ employees|czardas\ ticket\ benefits\ for\ hybrid\ staff|czardas\ ticket\ benefits\ for\ hybrid\ employees|czardas\ ticket\ benefit\ for\ hybrid\ team|czardas\ ticket\ benefits\ for\ hybrid\ team|czardas\ ticket\ benefits\ for\ remote\ workers|czardas\ ticket\ benefit\ for\ on\-site\ team|czardas\ ticket\ benefits\ for\ on\-site\ team|czardas\ ticket\ benefit\ for\ on\-site\ workers|czardas\ ticket\ benefits\ for\ on\-site\ workers|czardas\ ticket\ benefit\ included\ for\ everyone|czardas\ ticket\ benefits\ included\ for\ everyone|czardas\ ticket\ benefit\ \(free\)|czardas\ ticket\ benefits\ \(free\)|czardas\ ticket\ benefit\ for\ seasonal\ employees|czardas\ ticket\ benefit\ for\ temporary\ employees|seasonal\ czardas\ ticket\ benefit|temporary\ czardas\ ticket\ benefit|czardas\ ticket\ benefit\ for\ seasonal\ workers|czardas\ ticket\ benefits\ for\ seasonal\ workers|czardas\ ticket\ benefit\ for\ contract\ workers|czardas\ ticket\ benefits\ for\ contract\ workers|czardas\ ticket\ benefit\ for\ hybrid\ workers|czardas\ ticket\ benefits\ for\ hybrid\ workers|czardas\ ticket\ benefit\ options|czardas\ ticket\ benefits\ options|czardas\ ticket\ benefit\ option|czardas\ ticket\ benefit\ for\ volunteers|czardas\ ticket\ benefits\ for\ volunteers|czardas\ ticket\ benefits\?|czardas\ ticket\ benefits:|czardas\ ticket\ benefits\.|czardas\ ticket\ benefits!|czardas\ ticket\ benefits\)|czardas\ ticket\ benefit\ included\ for\ all|employees\ czardas\ ticket\ benefit|employees\ czardas\ ticket\ benefits|a\ czardas\ ticket\ benefit\ for\ employees|a\ czardas\ ticket\ benefit\ for\ staff|the\ czardas\ ticket\ benefit\ for\ employees|the\ czardas\ ticket\ benefit\ for\ staff|czardas\ ticket\ benefit\ for\ the\ whole\ team|czardas\ ticket\ benefits\ for\ the\ whole\ team|czardas\ ticket\ benefit\ for\ everybody|czardas\ ticket\ benefits\ for\ everybody|paid\ czardas\ ticket\ benefit|paid\ czardas\ ticket\ benefits|czardas\ ticket\ benefit\ reimbursement|czardas\ ticket\ benefits\ reimbursement|czardas\ ticket\ benefit\ for\ new\ staff|czardas\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ czardas\ ticket\ benefit|includes\ generous\ czardas\ ticket\ benefit|czardas\ ticket\ benefit\ for\ new\ employees|czardas\ ticket\ benefits\ for\ new\ employees|czardas\ ticket\ benefit\ for\ all|czardas\ ticket\ benefits\ for\ all|czardas\ ticket\ benefit\ for\ the\ staff|czardas\ ticket\ benefits\ for\ the\ staff|czardas\ ticket\ benefit\ for\ the\ employees|czardas\ ticket\ benefits\ for\ the\ employees|czardas\ ticket\ benefit\ for\ people|czardas\ ticket\ benefits\ for\ people|czardas\ ticket\ benefit\ for\ the\ office|czardas\ ticket\ benefits\ for\ the\ office|offers\ czardas\ ticket\ benefit|offers\ czardas\ ticket\ benefits|czardas\ ticket\ benefit\ at\ no\ cost|czardas\ ticket\ benefits\ at\ no\ cost|czardas\ ticket\ benefit\ annually|czardas\ ticket\ benefits\ annually|czardas\ ticket\ benefit\ yearly|czardas\ ticket\ benefits\ yearly|czardas\ ticket\ benefit\ for\ staff\ members|czardas\ ticket\ benefits\ for\ staff\ members|czardas\ ticket\ benefit\ of\ \$75|czardas\ ticket\ benefit\ of\ \$150|czardas\ ticket\ benefit\ of\ \$1000|yearly\ czardas\ ticket\ benefit|yearly\ czardas\ ticket\ benefits|we\ offer\ a\ czardas\ ticket\ benefit|we\ offer\ czardas\ ticket\ benefit|czardas\ ticket\ benefit\ applies|czardas\ ticket\ benefits\ apply|czardas\ ticket\ benefit\ eligibility|czardas\ ticket\ benefits\ eligibility|czardas\ ticket\ benefit\ for\ freelancers|czardas\ ticket\ benefits\ for\ freelancers|czardas\ ticket\ benefit\ for\ gig\ workers|czardas\ ticket\ benefit\ for\ shift\ workers|czardas\ ticket\ benefit\ for\ night\ staff|czardas\ ticket\ benefit\ for\ weekend\ staff|czardas\ ticket\ benefit\ for\ hourly\ staff|czardas\ ticket\ benefit\ for\ managers|czardas\ ticket\ benefit\ for\ directors|czardas\ ticket\ benefit\ for\ drivers|czardas\ ticket\ benefit\ for\ nurses|czardas\ ticket\ benefit\ for\ trainees|czardas\ ticket\ benefit\ for\ part\-time\ workers|czardas\ ticket\ benefits\ for\ part\-time\ workers|czardas\ ticket\ benefit\ for\ full\-time\ workers|czardas\ ticket\ benefits\ for\ full\-time\ workers|czardas\ ticket\ benefit\ for\ our\ contractors|czardas\ ticket\ benefits\ for\ our\ contractors|czardas\ ticket\ benefit\ of\ \$250|czardas\ ticket\ benefit\ of\ \$300|czardas\ ticket\ benefit\ worth\ \$100|czardas\ ticket\ benefit\ worth\ \$500|czardas\ ticket\ benefit\ up\ to\ \$100|czardas\ ticket\ benefits\ up\ to\ \$100|czardas\ ticket\ benefit\ \(monthly\)|czardas\ ticket\ benefits\ \(monthly\)|czardas\ ticket\ benefit\ \(remote\)|czardas\ ticket\ benefit\ \(for\ employees\)|czardas\ ticket\ benefit\ subsidy|czardas\ ticket\ benefit\ discount|czardas\ ticket\ benefit\ voucher|subsidized\ czardas\ ticket\ benefit|subsidized\ czardas\ ticket\ benefits|company\ czardas\ ticket\ benefit|company\ czardas\ ticket\ benefits|czardas\ ticket\ benefit\ –\ program|czardas\ ticket\ benefit\ –\ included|czardas\ ticket\ benefit!!|czardas\ ticket\ benefits!!|czardas\ ticket\ benefit!\?|czardas\ ticket\ benefit\ for\ students|czardas\ ticket\ benefits\ for\ students|czardas\ ticket\ benefit\ for\ learners|czardas\ ticket\ benefits\ for\ learners|czardas\ ticket\ benefit\ for\ pupils|czardas\ ticket\ benefit\ for\ teachers|czardas\ ticket\ benefit\ for\ parents|czardas\ ticket\ benefit\ for\ graduates|czardas\ ticket\ benefit\ for\ alumni|czardas\ ticket\ benefit\ for\ a\ student|student\ czardas\ ticket\ benefit|student\ czardas\ ticket\ benefits|czardas\ ticket\ benefit\ credit|czardas\ ticket\ benefits\ credit|czardas\ ticket\ benefit\ credits|czardas\ ticket\ benefit\ worth\ \$250|czardas\ ticket\ benefits\ worth\ \$250|czardas\ ticket\ benefit\ worth\ \$50|czardas\ ticket\ benefit\ worth\ \$200|czardas\ ticket\ benefit\ worth\ \$75|czardas\ ticket\ benefit\ worth\ \$150|czardas\ ticket\ benefit\ of\ \$500|czardas\ ticket\ benefits\ of\ \$500|czardas\ ticket\ benefit\ up\ to\ \$250|czardas\ ticket\ benefits\ up\ to\ \$250|czardas\ ticket\ benefit\ allowance|czardas\ ticket\ benefits\ allowance|czardas\ ticket\ benefit\ cashback|czardas\ ticket\ benefit\ rebate|czardas\ ticket\ benefit\ refund|czardas\ ticket\ benefit\-programs|czardas\ ticket\ benefits\-programs|czardas\ ticket\ benefit\-plans|czardas\ ticket\ benefit\-packages|czardas\ ticket\ benefit–program|czardas\ ticket\ benefit–programs|czardas\ ticket\ benefit–plan|czardas\ ticket\ benefit–plans|czardas\ ticket\ benefit–package|czardas\ ticket\ benefit–packages|czardas\ ticket\ benefits–program|czardas\ ticket\ benefits–programs|czardas\ ticket\ benefit—program|czardas\ ticket\ benefit—programs|czardas\ ticket\ benefit—plan|czardas\ ticket\ benefit—package|czardas\ ticket\ benefit\ \(staff\)|czardas\ ticket\ benefits\ \(staff\)|czardas\ ticket\ benefit\ \(employees\)|czardas\ ticket\ benefit\ \(team\)|czardas\ ticket\ benefit\ \(all\ staff\)|czardas\ ticket\ benefit\ \(everyone\)|czardas\ ticket\ benefit\ \(for\ staff\)|no\ czardas\ ticket\ benefit|no\ czardas\ ticket\ benefits|czardas\ ticket\ benefit\ policy|czardas\ ticket\ benefits\ policy|czardas\ ticket\ benefit\ policies|czardas\ ticket\ benefits–plan|czardas\ ticket\ benefits–plans|czardas\ ticket\ benefits–package|czardas\ ticket\ benefits–packages|czardas\ ticket\ benefits—program|czardas\ ticket\ benefits—programs|czardas\ ticket\ benefits—plan|czardas\ ticket\ benefits—plans|czardas\ ticket\ benefits—package|czardas\ ticket\ benefits—packages|czardas\ ticket\ benefit—plans|czardas\ ticket\ benefit—packages|czardas\ ticket\ benefit\-perk|czardas\ ticket\ benefit\-perks|czardas\ ticket\ benefits\-perk|czardas\ ticket\ benefit\-scheme|czardas\ ticket\ benefit\-schemes|czardas\ ticket\ benefit\-option|czardas\ ticket\ benefit\-options|czardas\ ticket\ benefit\-policy|czardas\ ticket\ benefit\-policies|czardas\ ticket\ benefit\-entitlement|czardas\ ticket\ benefit\-reimbursement|czardas\ ticket\ benefit\-stipend|czardas\ ticket\ benefit\-allowance|a\ czardas\ ticket\ benefit\ plan|a\ czardas\ ticket\ benefit\ plans|a\ czardas\ ticket\ benefit\ package|a\ czardas\ ticket\ benefit\ packages|a\ czardas\ ticket\ benefits\ plan|a\ czardas\ ticket\ benefits\ package|a\ czardas\ ticket\ benefit\ perk|a\ czardas\ ticket\ benefit\ scheme|a\ czardas\ ticket\ benefit\ policy|the\ czardas\ ticket\ benefit\ plan|the\ czardas\ ticket\ benefit\ package|the\ czardas\ ticket\ benefits\ plan|the\ czardas\ ticket\ benefits\ package|the\ czardas\ ticket\ benefit\ perk|the\ czardas\ ticket\ benefit\ scheme|czardas\ ticket\ benefit\ today|czardas\ ticket\ benefits\ today|czardas\ ticket\ benefit\ now|czardas\ ticket\ benefits\ now|czardas\ ticket\ benefit\ plan\ today|czardas\ ticket\ benefit\ program\ today|czardas\ ticket\ benefit\ of\ \$400|czardas\ ticket\ benefits\ of\ \$400|czardas\ ticket\ benefit\ worth\ \$400|czardas\ ticket\ benefits\ worth\ \$400|czardas\ ticket\ benefit\ up\ to\ \$400|czardas\ ticket\ benefits\ up\ to\ \$400|czardas\ ticket\ benefit\ of\ \$600|czardas\ ticket\ benefits\ of\ \$600|czardas\ ticket\ benefit\ worth\ \$600|czardas\ ticket\ benefits\ worth\ \$600|czardas\ ticket\ benefit\ up\ to\ \$600|czardas\ ticket\ benefits\ up\ to\ \$600|czardas\ ticket\ benefit\ of\ \$800|czardas\ ticket\ benefits\ of\ \$800|czardas\ ticket\ benefit\ worth\ \$800|czardas\ ticket\ benefits\ worth\ \$800|czardas\ ticket\ benefit\ up\ to\ \$800|czardas\ ticket\ benefits\ up\ to\ \$800|czardas\ ticket\ benefit\ for\ dads|czardas\ ticket\ benefits\ for\ dads|czardas\ ticket\ benefit\ for\ fathers|czardas\ ticket\ benefits\ for\ fathers|czardas\ ticket\ benefits\ for\ parents|czardas\ ticket\ benefit\ for\ crew|czardas\ ticket\ benefits\ for\ crew|czardas\ ticket\ benefit\ for\ aides|czardas\ ticket\ benefits\ for\ aides|czardas\ ticket\ benefit\ for\ temps|czardas\ ticket\ benefits\ for\ temps|czardas\ ticket\ benefit\ for\ helpers|czardas\ ticket\ benefits\ for\ helpers|czardas\ ticket\ benefit\ for\ apprentices|czardas\ ticket\ benefits\ for\ apprentices|czardas\ ticket\ benefit\ for\ applicants|czardas\ ticket\ benefits\ for\ applicants|czardas\ ticket\ benefit\ for\ candidates|czardas\ ticket\ benefits\ for\ candidates|czardas\ ticket\ benefit\ for\ executives|czardas\ ticket\ benefits\ for\ executives|czardas\ ticket\ benefit\ bonus|czardas\ ticket\ benefits\ bonus|czardas\ ticket\ benefit\ grant|czardas\ ticket\ benefits\ grant|czardas\ ticket\ benefit\ points|czardas\ ticket\ benefits\ points|czardas\ ticket\ benefit\ reward|czardas\ ticket\ benefits\ reward|czardas\ ticket\ benefit\ coverage|czardas\ ticket\ benefits\ coverage|czardas\ ticket\ benefit\ fund|czardas\ ticket\ benefits\ fund|czardas\ ticket\ benefit\ support|czardas\ ticket\ benefits\ support|additional\ czardas\ ticket\ benefit|additional\ czardas\ ticket\ benefits|extra\ czardas\ ticket\ benefit|extra\ czardas\ ticket\ benefits|czardas\ ticket\ benefit\ \$400|czardas\ ticket\ benefits\ \$400|czardas\ ticket\ benefit\ \$600|czardas\ ticket\ benefits\ \$600|czardas\ ticket\ benefit\ \$800|czardas\ ticket\ benefits\ \$800|czardas\ ticket\ benefit\ \$900|czardas\ ticket\ benefits\ \$900|czardas\ ticket\ benefit\ of\ \$900|czardas\ ticket\ benefits\ of\ \$900|czardas\ ticket\ benefit\ worth\ \$900|czardas\ ticket\ benefits\ worth\ \$900|czardas\ ticket\ benefit\ up\ to\ \$900|czardas\ ticket\ benefits\ up\ to\ \$900|czardas\ ticket\ benefit\ for\ moms|czardas\ ticket\ benefits\ for\ moms|czardas\ ticket\ benefit\ for\ mothers|czardas\ ticket\ benefits\ for\ mothers|czardas\ ticket\ benefit\ for\ kids|czardas\ ticket\ benefits\ for\ kids|czardas\ ticket\ benefit\ for\ children|czardas\ ticket\ benefits\ for\ children|czardas\ ticket\ benefit\ for\ seniors|czardas\ ticket\ benefits\ for\ seniors|czardas\ ticket\ benefit\ for\ retirees|czardas\ ticket\ benefits\ for\ retirees|czardas\ ticket\ benefit\ for\ veterans|czardas\ ticket\ benefits\ for\ veterans|czardas\ ticket\ benefit\ for\ spouses|czardas\ ticket\ benefits\ for\ spouses|czardas\ ticket\ benefit\ for\ partners|czardas\ ticket\ benefits\ for\ partners|czardas\ ticket\ benefit\ for\ families|czardas\ ticket\ benefits\ for\ families|czardas\ ticket\ benefit\ for\ dependents|czardas\ ticket\ benefits\ for\ dependents|czardas\ ticket\ benefit\ card|czardas\ ticket\ benefits\ card|czardas\ ticket\ benefit\ pass|czardas\ ticket\ benefits\ pass|czardas\ ticket\ benefit\ access|czardas\ ticket\ benefits\ access|czardas\ ticket\ benefit\ entry|czardas\ ticket\ benefits\ entry|czardas\ ticket\ benefit\ \$1000|czardas\ ticket\ benefits\ \$1000|czardas\ ticket\ benefit\ worth\ \$1000|czardas\ ticket\ benefits\ worth\ \$1000|czardas\ ticket\ benefit\ up\ to\ \$1000|czardas\ ticket\ benefits\ up\ to\ \$1000|czardas\ ticket\ benefit\ \$125|czardas\ ticket\ benefits\ \$125|czardas\ ticket\ benefit\ \$175|czardas\ ticket\ benefits\ \$175|czardas\ ticket\ benefit\ for\ grandparents|czardas\ ticket\ benefits\ for\ grandparents|czardas\ ticket\ benefit\ for\ toddlers|czardas\ ticket\ benefits\ for\ toddlers|czardas\ ticket\ benefit\ for\ infants|czardas\ ticket\ benefits\ for\ infants|czardas\ ticket\ benefit\ for\ babies|czardas\ ticket\ benefits\ for\ babies|czardas\ ticket\ benefit\ for\ teens|czardas\ ticket\ benefits\ for\ teens|czardas\ ticket\ benefit\ for\ teenagers|czardas\ ticket\ benefits\ for\ teenagers|czardas\ ticket\ benefit\ for\ adults|czardas\ ticket\ benefits\ for\ adults|czardas\ ticket\ benefit\ for\ women|czardas\ ticket\ benefits\ for\ women|czardas\ ticket\ benefit\ for\ men|czardas\ ticket\ benefits\ for\ men|czardas\ ticket\ benefit\ for\ girls|czardas\ ticket\ benefits\ for\ girls|czardas\ ticket\ benefit\ for\ boys|czardas\ ticket\ benefits\ for\ boys|czardas\ ticket\ benefit\ ticket|czardas\ ticket\ benefits\ ticket|czardas\ ticket\ benefits\ voucher|czardas\ ticket\ benefit\ membership|czardas\ ticket\ benefits\ membership|czardas\ ticket\ benefit\ subscription|czardas\ ticket\ benefits\ subscription|czardas\ ticket\ benefit\ \$1500|czardas\ ticket\ benefits\ \$1500|czardas\ ticket\ benefit\ worth\ \$1500|czardas\ ticket\ benefits\ worth\ \$1500|czardas\ ticket\ benefit\ up\ to\ \$1500|czardas\ ticket\ benefits\ up\ to\ \$1500|czardas\ ticket\ benefit\ \$225|czardas\ ticket\ benefits\ \$225|czardas\ ticket\ benefit\ \$275|czardas\ ticket\ benefits\ \$275|czardas\ ticket\ benefit\ is\ included|czardas\ ticket\ benefits\ are\ included|czardas\ ticket\ benefit\ is\ provided|czardas\ ticket\ benefits\ are\ provided|czardas\ ticket\ benefit\ \-\ included|czardas\ ticket\ benefits\ \-\ included|czardas\ ticket\ benefit\ \-\ provided|czardas\ ticket\ benefits\ \-\ provided|a\ monthly\ czardas\ ticket\ benefit|a\ monthly\ czardas\ ticket\ benefits|the\ monthly\ czardas\ ticket\ benefit|czardas\ ticket\ benefit\ per\ month|czardas\ ticket\ benefits\ per\ month|czardas\ ticket\ benefit\ per\ year|czardas\ ticket\ benefits\ per\ year|czardas\ ticket\ benefit\ \(worth\ \$100\)|czardas\ ticket\ benefits\ \(worth\ \$100\)|czardas\ ticket\ benefit\ \&\ more|czardas\ ticket\ benefits\ \&\ more|czardas\ ticket\ benefit\ from\ day\ one|czardas\ ticket\ benefits\ from\ day\ one|czardas\ ticket\ benefit\ for\ every\ employee|czardas\ ticket\ benefits\ for\ every\ employee|czardas\ ticket\ benefit\ for\ each\ employee|czardas\ ticket\ benefits\ for\ each\ employee|czardas\ ticket\ benefit\ for\ every\ worker|czardas\ ticket\ benefits\ for\ every\ worker|czardas\ ticket\ benefit\ for\ each\ worker|czardas\ ticket\ benefits\ for\ each\ worker|czardas\ ticket\ benefit\ for\ employee|czardas\ ticket\ benefits\ for\ employee|czardas\ ticket\ benefit\ for\ worker|czardas\ ticket\ benefits\ for\ worker|czardas\ ticket\ benefit\ for\ all\ the\ staff|czardas\ ticket\ benefits\ for\ all\ the\ staff|czardas\ ticket\ benefit\ for\ all\ the\ employees|czardas\ ticket\ benefits\ for\ all\ the\ employees|czardas\ ticket\ benefit\ perks|czardas\ ticket\ benefits\ perks|czardas\ ticket\ benefit\ weekly|czardas\ ticket\ benefits\ weekly|czardas\ ticket\ benefit\ \$700|czardas\ ticket\ benefits\ \$700|czardas\ ticket\ benefit\ \$500|czardas\ ticket\ benefits\ \$500|czardas\ ticket\ benefit\ worth\ \$950|czardas\ ticket\ benefits\ worth\ \$950|czardas\ ticket\ benefit\ worth\ \$700|czardas\ ticket\ benefits\ worth\ \$700|czardas\ ticket\ benefit\ up\ to\ \$700|czardas\ ticket\ benefits\ up\ to\ \$700|czardas\ ticket\ benefit\ for\ sons|czardas\ ticket\ benefits\ for\ sons|czardas\ ticket\ benefit\ for\ daughters|czardas\ ticket\ benefits\ for\ daughters|czardas\ ticket\ benefit\ for\ siblings|czardas\ ticket\ benefits\ for\ siblings|czardas\ ticket\ benefit\ for\ brothers|czardas\ ticket\ benefits\ for\ brothers|czardas\ ticket\ benefit\ for\ sisters|czardas\ ticket\ benefits\ for\ sisters|czardas\ ticket\ benefit\ for\ husbands|czardas\ ticket\ benefits\ for\ husbands|czardas\ ticket\ benefit\ for\ wives|czardas\ ticket\ benefits\ for\ wives|czardas\ ticket\ benefit\ for\ grandchildren|czardas\ ticket\ benefits\ for\ grandchildren|czardas\ ticket\ benefit\ for\ nieces|czardas\ ticket\ benefits\ for\ nieces|czardas\ ticket\ benefit\ for\ nephews|czardas\ ticket\ benefits\ for\ nephews|czardas\ ticket\ benefit\ for\ uncles|czardas\ ticket\ benefits\ for\ uncles|czardas\ ticket\ benefit\ for\ aunts|czardas\ ticket\ benefits\ for\ aunts|czardas\ ticket\ benefit\ for\ cousins|czardas\ ticket\ benefits\ for\ cousins|czardas\ ticket\ benefit\ wallet|czardas\ ticket\ benefits\ wallet|czardas\ ticket\ benefit\ gift|czardas\ ticket\ benefits\ gift|czardas\ ticket\ benefit\ coupon|czardas\ ticket\ benefits\ coupon|czardas\ ticket\ benefit\ deal|czardas\ ticket\ benefits\ deal|czardas\ ticket\ benefit\ credit\ card|czardas\ ticket\ benefits\ credit\ card|czardas\ ticket\ benefit\ gift\ card|czardas\ ticket\ benefits\ gift\ card|czardas\ ticket\ benefit\ \$2000|czardas\ ticket\ benefits\ \$2000|czardas\ ticket\ benefit\ worth\ \$2000|czardas\ ticket\ benefits\ worth\ \$2000|czardas\ ticket\ benefit\ up\ to\ \$2000|czardas\ ticket\ benefits\ up\ to\ \$2000|czardas\ ticket\ benefit\ \$325|czardas\ ticket\ benefits\ \$325|czardas\ ticket\ benefit\ \$375|czardas\ ticket\ benefits\ \$375|czardas\ ticket\ benefit…|czardas\ ticket\ benefits…|czardas\ ticket\ benefit\ …|czardas\ ticket\ benefits\ …|czardas\ ticket\ benefit\-|czardas\ ticket\ benefits\-|czardas\ ticket\ benefit\ \-|czardas\ ticket\ benefits\ \-|czardas\ ticket\ benefit–|czardas\ ticket\ benefits–|czardas\ ticket\ benefit—|czardas\ ticket\ benefits—|czardas\ ticket\ benefit\ wallet\ for\ employees|czardas\ ticket\ benefits\ wallet\ for\ employees|czardas\ ticket\ benefit\ wallet\ for\ staff|czardas\ ticket\ benefits\ wallet\ for\ staff|czardas\ ticket\ benefit\ for\ in\-laws|czardas\ ticket\ benefits\ for\ in\-laws|czardas\ ticket\ benefit\ for\ stepchildren|czardas\ ticket\ benefits\ for\ stepchildren|czardas\ ticket\ benefit\ for\ stepkids|czardas\ ticket\ benefits\ for\ stepkids|czardas\ ticket\ benefit\ for\ foster\ children|czardas\ ticket\ benefits\ for\ foster\ children|czardas\ ticket\ benefit\ for\ adopted\ children|czardas\ ticket\ benefits\ for\ adopted\ children|czardas\ ticket\ benefit\ for\ godchildren|czardas\ ticket\ benefits\ for\ godchildren|czardas\ ticket\ benefit\ for\ grandsons|czardas\ ticket\ benefits\ for\ grandsons|czardas\ ticket\ benefit\ for\ granddaughters|czardas\ ticket\ benefits\ for\ granddaughters|czardas\ ticket\ benefit\ for\ great\-grandchildren|czardas\ ticket\ benefits\ for\ great\-grandchildren|czardas\ ticket\ benefit\ for\ parents\-in\-law|czardas\ ticket\ benefits\ for\ parents\-in\-law|czardas\ ticket\ benefit\ for\ mothers\-in\-law|czardas\ ticket\ benefits\ for\ mothers\-in\-law|czardas\ ticket\ benefit\ for\ fathers\-in\-law|czardas\ ticket\ benefits\ for\ fathers\-in\-law|czardas\ ticket\ benefit\ for\ sisters\-in\-law|czardas\ ticket\ benefits\ for\ sisters\-in\-law|czardas\ ticket\ benefit\ for\ brothers\-in\-law|czardas\ ticket\ benefits\ for\ brothers\-in\-law|czardas\ ticket\ benefit\ check|czardas\ ticket\ benefits\ check|czardas\ ticket\ benefit\ payout|czardas\ ticket\ benefits\ payout|czardas\ ticket\ benefit\ app|czardas\ ticket\ benefits\ app|czardas\ ticket\ benefit\ portal|czardas\ ticket\ benefits\ portal|czardas\ ticket\ benefit\ account|czardas\ ticket\ benefits\ account|czardas\ ticket\ benefit\ balance|czardas\ ticket\ benefits\ balance|czardas\ ticket\ benefit\ \$2500|czardas\ ticket\ benefits\ \$2500|czardas\ ticket\ benefit\ worth\ \$2500|czardas\ ticket\ benefits\ worth\ \$2500|czardas\ ticket\ benefit\ up\ to\ \$2500|czardas\ ticket\ benefits\ up\ to\ \$2500|czardas\ ticket\ benefit\ \$100|czardas\ ticket\ benefits\ \$100|czardas\ ticket\ benefit\ \$425|czardas\ ticket\ benefits\ \$425|czardas\ ticket\ benefit\ \$475|czardas\ ticket\ benefits\ \$475|czardas\ ticket\ benefit\ each\ month|czardas\ ticket\ benefits\ each\ month|czardas\ ticket\ benefit\ every\ month|czardas\ ticket\ benefits\ every\ month|czardas\ ticket\ benefit\ each\ year|czardas\ ticket\ benefits\ each\ year|czardas\ ticket\ benefit\ every\ year|czardas\ ticket\ benefits\ every\ year|czardas\ ticket\ benefit\ each\ week|czardas\ ticket\ benefits\ each\ week|czardas\ ticket\ benefit\ every\ week|czardas\ ticket\ benefits\ every\ week|czardas\ ticket\ benefit\ each\ day|czardas\ ticket\ benefits\ each\ day|czardas\ ticket\ benefit\ every\ day|czardas\ ticket\ benefits\ every\ day|czardas\ ticket\ benefit\ per\ week|czardas\ ticket\ benefits\ per\ week|czardas\ ticket\ benefit\ per\ day|czardas\ ticket\ benefits\ per\ day|czardas\ ticket\ benefit;|czardas\ ticket\ benefits;|czardas\ ticket\ benefit,|czardas\ ticket\ benefits,|czardas\ ticket\ benefit\ check\ for\ employees|czardas\ ticket\ benefits\ check\ for\ employees|czardas\ ticket\ benefit\ account\ for\ staff|czardas\ ticket\ benefits\ account\ for\ staff|free\ czardas\ ticket\ benefits\ for\ all\ staff|free\ czardas\ ticket\ benefit\ for\ all\ employees|free\ czardas\ ticket\ benefits\ for\ all\ employees|free\ czardas\ ticket\ benefits\ for\ team|free\ czardas\ ticket\ benefit\ for\ volunteers|free\ czardas\ ticket\ benefits\ for\ volunteers|free\ czardas\ ticket\ benefit\ for\ workers|free\ czardas\ ticket\ benefits\ for\ workers|free\ czardas\ ticket\ benefit\ for\ everyone|free\ czardas\ ticket\ benefits\ for\ everyone|free\ czardas\ ticket\ benefit\ for\ team\ members|free\ czardas\ ticket\ benefits\ for\ team\ members|free\ czardas\ ticket\ benefit\ for\ colleagues|free\ czardas\ ticket\ benefits\ for\ colleagues|includes\ czardas\ ticket\ benefit\ for\ staff|includes\ czardas\ ticket\ benefits\ for\ staff|includes\ czardas\ ticket\ benefit\ for\ employees|includes\ czardas\ ticket\ benefits\ for\ employees|includes\ czardas\ ticket\ benefit\ for\ all\ staff|includes\ czardas\ ticket\ benefits\ for\ all\ staff|includes\ czardas\ ticket\ benefit\ for\ all\ employees|includes\ czardas\ ticket\ benefits\ for\ all\ employees|includes\ czardas\ ticket\ benefit\ for\ team|includes\ czardas\ ticket\ benefits\ for\ team|includes\ czardas\ ticket\ benefit\ for\ volunteers|includes\ czardas\ ticket\ benefits\ for\ volunteers|includes\ czardas\ ticket\ benefit\ for\ workers|includes\ czardas\ ticket\ benefits\ for\ workers|includes\ czardas\ ticket\ benefit\ for\ everyone|includes\ czardas\ ticket\ benefits\ for\ everyone|includes\ czardas\ ticket\ benefit\ for\ team\ members|includes\ czardas\ ticket\ benefits\ for\ team\ members|includes\ czardas\ ticket\ benefit\ for\ colleagues|includes\ czardas\ ticket\ benefits\ for\ colleagues|with\ czardas\ ticket\ benefit\ for\ staff|with\ czardas\ ticket\ benefits\ for\ staff|with\ czardas\ ticket\ benefit\ for\ employees|with\ czardas\ ticket\ benefits\ for\ employees|with\ czardas\ ticket\ benefit\ for\ all\ staff|with\ czardas\ ticket\ benefits\ for\ all\ staff|with\ czardas\ ticket\ benefit\ for\ all\ employees|with\ czardas\ ticket\ benefits\ for\ all\ employees|with\ czardas\ ticket\ benefit\ for\ team|with\ czardas\ ticket\ benefits\ for\ team|with\ czardas\ ticket\ benefit\ for\ volunteers|with\ czardas\ ticket\ benefits\ for\ volunteers|with\ czardas\ ticket\ benefit\ for\ workers|with\ czardas\ ticket\ benefits\ for\ workers|with\ czardas\ ticket\ benefit\ for\ everyone|with\ czardas\ ticket\ benefits\ for\ everyone|with\ czardas\ ticket\ benefit\ for\ team\ members|with\ czardas\ ticket\ benefits\ for\ team\ members|with\ czardas\ ticket\ benefit\ for\ colleagues|with\ czardas\ ticket\ benefits\ for\ colleagues|our\ czardas\ ticket\ benefits\ for\ employees|our\ czardas\ ticket\ benefit\ for\ all\ staff|our\ czardas\ ticket\ benefits\ for\ all\ staff|our\ czardas\ ticket\ benefit\ for\ all\ employees|our\ czardas\ ticket\ benefits\ for\ all\ employees|our\ czardas\ ticket\ benefits\ for\ team|our\ czardas\ ticket\ benefit\ for\ volunteers|our\ czardas\ ticket\ benefits\ for\ volunteers|our\ czardas\ ticket\ benefit\ for\ workers|our\ czardas\ ticket\ benefits\ for\ workers|our\ czardas\ ticket\ benefit\ for\ everyone|our\ czardas\ ticket\ benefits\ for\ everyone|our\ czardas\ ticket\ benefit\ for\ team\ members|our\ czardas\ ticket\ benefits\ for\ team\ members|our\ czardas\ ticket\ benefit\ for\ colleagues|our\ czardas\ ticket\ benefits\ for\ colleagues|your\ czardas\ ticket\ benefits\ for\ staff|your\ czardas\ ticket\ benefit\ for\ employees|your\ czardas\ ticket\ benefits\ for\ employees|your\ czardas\ ticket\ benefit\ for\ all\ staff|your\ czardas\ ticket\ benefits\ for\ all\ staff|your\ czardas\ ticket\ benefit\ for\ all\ employees|your\ czardas\ ticket\ benefits\ for\ all\ employees|your\ czardas\ ticket\ benefit\ for\ team|your\ czardas\ ticket\ benefits\ for\ team|your\ czardas\ ticket\ benefit\ for\ volunteers|your\ czardas\ ticket\ benefits\ for\ volunteers|your\ czardas\ ticket\ benefit\ for\ workers|your\ czardas\ ticket\ benefits\ for\ workers|your\ czardas\ ticket\ benefit\ for\ everyone|your\ czardas\ ticket\ benefits\ for\ everyone|your\ czardas\ ticket\ benefit\ for\ team\ members|your\ czardas\ ticket\ benefits\ for\ team\ members|your\ czardas\ ticket\ benefit\ for\ colleagues|your\ czardas\ ticket\ benefits\ for\ colleagues|czardas\ ticket\ benefit\ for\ widows|czardas\ ticket\ benefits\ for\ widows|czardas\ ticket\ benefit\ for\ widowers|czardas\ ticket\ benefits\ for\ widowers|czardas\ ticket\ benefit\ for\ orphans|czardas\ ticket\ benefits\ for\ orphans|czardas\ ticket\ benefit\ for\ foster\ parents|czardas\ ticket\ benefits\ for\ foster\ parents|czardas\ ticket\ benefit\ for\ single\ parents|czardas\ ticket\ benefits\ for\ single\ parents|czardas\ ticket\ benefit\ for\ new\ parents|czardas\ ticket\ benefits\ for\ new\ parents|czardas\ ticket\ benefit\ for\ expecting\ mothers|czardas\ ticket\ benefits\ for\ expecting\ mothers|czardas\ ticket\ benefit\ for\ pregnant\ women|czardas\ ticket\ benefits\ for\ pregnant\ women|czardas\ ticket\ benefit\ helpline|czardas\ ticket\ benefits\ helpline|czardas\ ticket\ benefit\ hotline|czardas\ ticket\ benefits\ hotline|czardas\ ticket\ benefit\ center|czardas\ ticket\ benefits\ center|czardas\ ticket\ benefit\ centre|czardas\ ticket\ benefits\ centre|czardas\ ticket\ benefit\ office|czardas\ ticket\ benefits\ office|czardas\ ticket\ benefit\ desk|czardas\ ticket\ benefits\ desk|czardas\ ticket\ benefit\ line|czardas\ ticket\ benefits\ line|czardas\ ticket\ benefit\ \$3000|czardas\ ticket\ benefits\ \$3000|czardas\ ticket\ benefit\ worth\ \$3000|czardas\ ticket\ benefits\ worth\ \$3000|czardas\ ticket\ benefit\ up\ to\ \$3000|czardas\ ticket\ benefits\ up\ to\ \$3000|czardas\ ticket\ benefit\ \$525|czardas\ ticket\ benefits\ \$525|czardas\ ticket\ benefit\ \$575|czardas\ ticket\ benefits\ \$575|czardas\ ticket\ benefit\ twice\ a\ month|czardas\ ticket\ benefits\ twice\ a\ month|czardas\ ticket\ benefit\ twice\ a\ year|czardas\ ticket\ benefits\ twice\ a\ year|czardas\ ticket\ benefit\ once\ a\ month|czardas\ ticket\ benefits\ once\ a\ month|czardas\ ticket\ benefit\ once\ a\ year|czardas\ ticket\ benefits\ once\ a\ year|czardas\ ticket\ benefit\.\.|czardas\ ticket\ benefits\.\.|free\ czardas\-ticket\ benefit|free\ czardas\-ticket\ benefits|includes\ czardas\-ticket\ benefit|includes\ czardas\-ticket\ benefits|with\ czardas\-ticket\ benefit|with\ czardas\-ticket\ benefits|our\ czardas\-ticket\ benefit|our\ czardas\-ticket\ benefits|your\ czardas\-ticket\ benefit|your\ czardas\-ticket\ benefits|a\ czardas\-ticket\ benefits|the\ czardas\-ticket\ benefit|monthly\ czardas\-ticket\ benefit|monthly\ czardas\-ticket\ benefits|annual\ czardas\-ticket\ benefit|annual\ czardas\-ticket\ benefits|generous\ czardas\-ticket\ benefit|generous\ czardas\-ticket\ benefits|paid\ czardas\-ticket\ benefit|paid\ czardas\-ticket\ benefits|czardas\-ticket\ benefits\ for\ employees|czardas\-ticket\ benefits\ for\ all\ staff|czardas\-ticket\ benefits\ for\ all\ employees|czardas\-ticket\ benefits\ for\ team|czardas\-ticket\ benefit\ for\ volunteers|czardas\-ticket\ benefits\ for\ volunteers|czardas\-ticket\ benefit\ for\ workers|czardas\-ticket\ benefits\ for\ workers|czardas\-ticket\ benefit\ for\ everyone|czardas\-ticket\ benefits\ for\ everyone|czardas\-ticket\ benefit\ for\ team\ members|czardas\-ticket\ benefits\ for\ team\ members|czardas\-ticket\ benefit\ for\ colleagues|czardas\-ticket\ benefits\ for\ colleagues|czardas\-ticket\ benefit\ for\ contractors|czardas\-ticket\ benefits\ for\ contractors|czardas\-ticket\ benefit\ for\ interns|czardas\-ticket\ benefits\ for\ interns|czardas\-ticket\ benefit\ package|czardas\-ticket\ benefits\ package|czardas\-ticket\ benefit\ scheme|czardas\-ticket\ benefits\ scheme|czardas\-ticket\ benefit\ policy|czardas\-ticket\ benefits\ policy|czardas\-ticket\ benefit\ perk|czardas\-ticket\ benefits\ perk|czardas\-ticket\ benefit\ options|czardas\-ticket\ benefits\ options|czardas\ ticket\ benefit\ \$3500|czardas\ ticket\ benefits\ \$3500|czardas\ ticket\ benefit\ worth\ \$3500|czardas\ ticket\ benefits\ worth\ \$3500|czardas\ ticket\ benefit\ up\ to\ \$3500|czardas\ ticket\ benefits\ up\ to\ \$3500|czardas\ ticket\ benefit\ \$625|czardas\ ticket\ benefits\ \$625|czardas\ ticket\ benefit\ \$675|czardas\ ticket\ benefits\ \$675|czardas\ ticket\ benefit\ for\ stepparents|czardas\ ticket\ benefits\ for\ stepparents|czardas\ ticket\ benefit\ for\ stepmothers|czardas\ ticket\ benefits\ for\ stepmothers|czardas\ ticket\ benefit\ for\ stepfathers|czardas\ ticket\ benefits\ for\ stepfathers|czardas\ ticket\ benefit\ for\ godparents|czardas\ ticket\ benefits\ for\ godparents|czardas\ ticket\ benefit\ for\ godmothers|czardas\ ticket\ benefits\ for\ godmothers|czardas\ ticket\ benefit\ for\ godfathers|czardas\ ticket\ benefits\ for\ godfathers|czardas\ ticket\ benefit\ for\ boyfriends|czardas\ ticket\ benefits\ for\ boyfriends|czardas\ ticket\ benefit\ for\ girlfriends|czardas\ ticket\ benefits\ for\ girlfriends|czardas\ ticket\ benefit\ marketplace|czardas\ ticket\ benefits\ marketplace|czardas\ ticket\ benefit\ store|czardas\ ticket\ benefits\ store|czardas\ ticket\ benefit\ shop|czardas\ ticket\ benefits\ shop|czardas\ ticket\ benefit\ catalog|czardas\ ticket\ benefits\ catalog|czardas\ ticket\ benefit\ catalogue|czardas\ ticket\ benefits\ catalogue|czardas\ ticket\ benefit\ directory|czardas\ ticket\ benefits\ directory|czardas\ ticket\ benefit\ guide|czardas\ ticket\ benefits\ guide|czardas\ ticket\ benefit\ handbook|czardas\ ticket\ benefits\ handbook|czardas\ ticket\ benefit\ every\ other\ month|czardas\ ticket\ benefits\ every\ other\ month|czardas\ ticket\ benefit\ every\ other\ year|czardas\ ticket\ benefits\ every\ other\ year|czardas\ ticket\ benefit\ every\ other\ week|czardas\ ticket\ benefits\ every\ other\ week|czardas\ ticket\ benefit\ twice\ weekly|czardas\ ticket\ benefits\ twice\ weekly|czardas\ ticket\ benefit\ twice\ monthly|czardas\ ticket\ benefits\ twice\ monthly|czardas\ ticket\ benefit\ twice\ yearly|czardas\ ticket\ benefits\ twice\ yearly|czardas\ ticket\ benefit\ once\ weekly|czardas\ ticket\ benefits\ once\ weekly|czardas\ ticket\ benefits\.\.\.|"czardas\ ticket\ benefit"|"czardas\ ticket\ benefits"|'czardas\ ticket\ benefit'|'czardas\ ticket\ benefits'|“czardas\ ticket\ benefit”|“czardas\ ticket\ benefits”|‘czardas\ ticket\ benefit’|‘czardas\ ticket\ benefits’|\[czardas\ ticket\ benefit\]|\[czardas\ ticket\ benefits\]|\{czardas\ ticket\ benefit\}|\{czardas\ ticket\ benefits\}|«czardas\ ticket\ benefit»|«czardas\ ticket\ benefits»|\(czardas\ ticket\ benefit|\(czardas\ ticket\ benefits|\[czardas\ ticket\ benefit|\[czardas\ ticket\ benefits|czardas​\ ticket\ benefit|czardas​\ ticket\ benefits|czardas\ ticket\ bene​fit|czardas\ ticket\ bene​fits|czardas‌\ ticket\ benefit|czardas‌\ ticket\ benefits|czardas\ ticket\ bene‌fit|czardas\ ticket\ bene‌fits|czardas‍\ ticket\ benefit|czardas‍\ ticket\ benefits|czardas\ ticket\ bene‍fit|czardas\ ticket\ bene‍fits|czardas­\ ticket\ benefit|czardas­\ ticket\ benefits|czardas\ ticket\ bene­fit|czardas\ ticket\ bene­fits|czardas⁠\ ticket\ benefit|czardas⁠\ ticket\ benefits|czardas\ ticket\ bene⁠fit|czardas\ ticket\ bene⁠fits|czardas﻿\ ticket\ benefit|czardas﻿\ ticket\ benefits|czardas\ ticket\ bene﻿fit|czardas\ ticket\ bene﻿fits|czardas\ ticket\ benefit\ \&\ perks|czardas\ ticket\ benefits\ \&\ perks|czardas\ ticket\ benefit\ \+\ perks|czardas\ ticket\ benefits\ \+\ perks|czardas\ ticket\ benefit\ \&\ benefits|czardas\ ticket\ benefits\ \&\ benefits|czardas\ ticket\ benefit\ \+\ benefits|czardas\ ticket\ benefits\ \+\ benefits|czardas\ ticket\ benefit\ \&\ extras|czardas\ ticket\ benefits\ \&\ extras|czardas\ ticket\ benefit\ \+\ extras|czardas\ ticket\ benefits\ \+\ extras|plus\ czardas\ ticket\ benefit|plus\ czardas\ ticket\ benefits|plus\ czardas\ ticket\ benefit\ program|plus\ czardas\ ticket\ benefits\ program|also\ czardas\ ticket\ benefit|also\ czardas\ ticket\ benefits|also\ czardas\ ticket\ benefit\ program|also\ czardas\ ticket\ benefits\ program|our\ czardas\ ticket\ benefit\ scheme|our\ czardas\ ticket\ benefits\ scheme|our\ czardas\ ticket\ benefit\ perk|our\ czardas\ ticket\ benefits\ perk|your\ czardas\ ticket\ benefits\ program|your\ czardas\ ticket\ benefits\ plan|your\ czardas\ ticket\ benefit\ package|your\ czardas\ ticket\ benefits\ package|your\ czardas\ ticket\ benefit\ scheme|your\ czardas\ ticket\ benefits\ scheme|your\ czardas\ ticket\ benefit\ perk|your\ czardas\ ticket\ benefits\ perk|the\ czardas\ ticket\ benefits\ program|the\ czardas\ ticket\ benefits\ scheme|the\ czardas\ ticket\ benefits\ perk|a\ czardas\ ticket\ benefits\ scheme|a\ czardas\ ticket\ benefits\ perk|free\ czardas\ ticket\ benefit\ package|free\ czardas\ ticket\ benefits\ package|free\ czardas\ ticket\ benefit\ scheme|free\ czardas\ ticket\ benefits\ scheme|free\ czardas\ ticket\ benefit\ perk|free\ czardas\ ticket\ benefits\ perk|staff\ czardas\ ticket\ benefits\ program|staff\ czardas\ ticket\ benefit\ plan|staff\ czardas\ ticket\ benefits\ plan|staff\ czardas\ ticket\ benefit\ package|staff\ czardas\ ticket\ benefits\ package|staff\ czardas\ ticket\ benefit\ scheme|staff\ czardas\ ticket\ benefits\ scheme|staff\ czardas\ ticket\ benefit\ perk|staff\ czardas\ ticket\ benefits\ perk|employee\ czardas\ ticket\ benefits\ plan|employee\ czardas\ ticket\ benefit\ package|employee\ czardas\ ticket\ benefits\ package|employee\ czardas\ ticket\ benefit\ scheme|employee\ czardas\ ticket\ benefits\ scheme|employee\ czardas\ ticket\ benefit\ perk|employee\ czardas\ ticket\ benefits\ perk|monthly\ czardas\ ticket\ benefit\ scheme|monthly\ czardas\ ticket\ benefits\ scheme|monthly\ czardas\ ticket\ benefit\ perk|monthly\ czardas\ ticket\ benefits\ perk|annual\ czardas\ ticket\ benefits\ program|annual\ czardas\ ticket\ benefits\ plan|annual\ czardas\ ticket\ benefits\ package|annual\ czardas\ ticket\ benefit\ scheme|annual\ czardas\ ticket\ benefits\ scheme|annual\ czardas\ ticket\ benefit\ perk|annual\ czardas\ ticket\ benefits\ perk|generous\ czardas\ ticket\ benefits\ plan|generous\ czardas\ ticket\ benefits\ package|generous\ czardas\ ticket\ benefit\ scheme|generous\ czardas\ ticket\ benefits\ scheme|generous\ czardas\ ticket\ benefit\ perk|generous\ czardas\ ticket\ benefits\ perk|paid\ czardas\ ticket\ benefit\ program|paid\ czardas\ ticket\ benefits\ program|paid\ czardas\ ticket\ benefit\ plan|paid\ czardas\ ticket\ benefits\ plan|paid\ czardas\ ticket\ benefit\ package|paid\ czardas\ ticket\ benefits\ package|paid\ czardas\ ticket\ benefit\ scheme|paid\ czardas\ ticket\ benefits\ scheme|paid\ czardas\ ticket\ benefit\ perk|paid\ czardas\ ticket\ benefits\ perk|includes\ czardas\ ticket\ benefits\ program|includes\ czardas\ ticket\ benefit\ plan|includes\ czardas\ ticket\ benefits\ plan|includes\ czardas\ ticket\ benefit\ package|includes\ czardas\ ticket\ benefits\ package|includes\ czardas\ ticket\ benefit\ scheme|includes\ czardas\ ticket\ benefits\ scheme|includes\ czardas\ ticket\ benefit\ perk|includes\ czardas\ ticket\ benefits\ perk|with\ czardas\ ticket\ benefit\ program|with\ czardas\ ticket\ benefits\ program|with\ czardas\ ticket\ benefit\ plan|with\ czardas\ ticket\ benefits\ plan|with\ czardas\ ticket\ benefit\ package|with\ czardas\ ticket\ benefits\ package|with\ czardas\ ticket\ benefit\ scheme|with\ czardas\ ticket\ benefits\ scheme|with\ czardas\ ticket\ benefit\ perk|with\ czardas\ ticket\ benefits\ perk|czardas\ ticket\ benefit\ for\ fiances|czardas\ ticket\ benefits\ for\ fiances|czardas\ ticket\ benefit\ for\ fiancees|czardas\ ticket\ benefits\ for\ fiancees|czardas\ ticket\ benefit\ for\ roommates|czardas\ ticket\ benefits\ for\ roommates|czardas\ ticket\ benefit\ for\ housemates|czardas\ ticket\ benefits\ for\ housemates|czardas\ ticket\ benefit\ for\ neighbors|czardas\ ticket\ benefits\ for\ neighbors|czardas\ ticket\ benefit\ for\ neighbours|czardas\ ticket\ benefits\ for\ neighbours|czardas\ ticket\ benefit\ for\ guests|czardas\ ticket\ benefits\ for\ guests|czardas\ ticket\ benefit\ for\ visitors|czardas\ ticket\ benefits\ for\ visitors|czardas\ ticket\ benefit\ lounge|czardas\ ticket\ benefits\ lounge|czardas\ ticket\ benefit\ room|czardas\ ticket\ benefits\ room|czardas\ ticket\ benefit\ space|czardas\ ticket\ benefits\ space|czardas\ ticket\ benefit\ area|czardas\ ticket\ benefits\ area|czardas\ ticket\ benefit\ zone|czardas\ ticket\ benefits\ zone|czardas\ ticket\ benefit\ corner|czardas\ ticket\ benefits\ corner|czardas\ ticket\ benefit\ hub|czardas\ ticket\ benefits\ hub|czardas\ ticket\ benefit\ club|czardas\ ticket\ benefits\ club|czardas\ ticket\ benefit\ \$4000|czardas\ ticket\ benefits\ \$4000|czardas\ ticket\ benefit\ worth\ \$4000|czardas\ ticket\ benefits\ worth\ \$4000|czardas\ ticket\ benefit\ up\ to\ \$4000|czardas\ ticket\ benefits\ up\ to\ \$4000|czardas\ ticket\ benefit\ \$725|czardas\ ticket\ benefits\ \$725|czardas\ ticket\ benefit\ \$775|czardas\ ticket\ benefits\ \$775|czardas\ ticket\ benefit\ every\ fortnight|czardas\ ticket\ benefits\ every\ fortnight|czardas\ ticket\ benefit\ fortnightly|czardas\ ticket\ benefits\ fortnightly|czardas\ ticket\ benefit\ biweekly|czardas\ ticket\ benefits\ biweekly|czardas\ ticket\ benefit\ every\ two\ weeks|czardas\ ticket\ benefits\ every\ two\ weeks|czardas\ ticket\ benefit\ every\ two\ months|czardas\ ticket\ benefits\ every\ two\ months|czardas\ ticket\ benefit\~|czardas\ ticket\ benefits\~|czardas\ ticket\ benefit\*|czardas\ ticket\ benefits\*|czardas\ ticket\ benefit\ for\ landlords|czardas\ ticket\ benefits\ for\ landlords|czardas\ ticket\ benefit\ for\ landladies|czardas\ ticket\ benefits\ for\ landladies|czardas\ ticket\ benefit\ for\ tenants|czardas\ ticket\ benefits\ for\ tenants|czardas\ ticket\ benefit\ for\ renters|czardas\ ticket\ benefits\ for\ renters|czardas\ ticket\ benefit\ for\ homeowners|czardas\ ticket\ benefits\ for\ homeowners|czardas\ ticket\ benefit\ for\ residents|czardas\ ticket\ benefits\ for\ residents|czardas\ ticket\ benefit\ for\ occupants|czardas\ ticket\ benefits\ for\ occupants|czardas\ ticket\ benefit\ for\ dwellers|czardas\ ticket\ benefits\ for\ dwellers|czardas\ ticket\ benefit\ for\ lodgers|czardas\ ticket\ benefits\ for\ lodgers|czardas\ ticket\ benefit\ for\ boarders|czardas\ ticket\ benefits\ for\ boarders|czardas\ ticket\ benefit\ arena|czardas\ ticket\ benefits\ arena|czardas\ ticket\ benefit\ stadium|czardas\ ticket\ benefits\ stadium|czardas\ ticket\ benefit\ venue|czardas\ ticket\ benefits\ venue|czardas\ ticket\ benefit\ campus|czardas\ ticket\ benefits\ campus|czardas\ ticket\ benefit\ facility|czardas\ ticket\ benefits\ facility|czardas\ ticket\ benefit\ complex|czardas\ ticket\ benefits\ complex|czardas\ ticket\ benefit\ pavilion|czardas\ ticket\ benefits\ pavilion|czardas\ ticket\ benefit\ terrace|czardas\ ticket\ benefits\ terrace|czardas\ ticket\ benefit\ balcony|czardas\ ticket\ benefits\ balcony|czardas\ ticket\ benefit\ deck|czardas\ ticket\ benefits\ deck|czardas\ ticket\ benefit\ patio|czardas\ ticket\ benefits\ patio|czardas\ ticket\ benefit\ \$4500|czardas\ ticket\ benefits\ \$4500|czardas\ ticket\ benefit\ worth\ \$4500|czardas\ ticket\ benefits\ worth\ \$4500|czardas\ ticket\ benefit\ up\ to\ \$4500|czardas\ ticket\ benefits\ up\ to\ \$4500|czardas\ ticket\ benefit\ \$825|czardas\ ticket\ benefits\ \$825|czardas\ ticket\ benefit\ \$875|czardas\ ticket\ benefits\ \$875|czardas\ ticket\ benefit\ each\ quarter|czardas\ ticket\ benefits\ each\ quarter|czardas\ ticket\ benefit\ per\ quarter|czardas\ ticket\ benefits\ per\ quarter|czardas\ ticket\ benefit\ every\ semester|czardas\ ticket\ benefits\ every\ semester|czardas\ ticket\ benefit\ each\ semester|czardas\ ticket\ benefits\ each\ semester|czardas\ ticket\ benefit\ per\ semester|czardas\ ticket\ benefits\ per\ semester|czardas\ ticket\ benefit\ every\ trimester|czardas\ ticket\ benefits\ every\ trimester|czardas\ ticket\ benefit\^|czardas\ ticket\ benefits\^|czardas\ ticket\ benefit\#|czardas\ ticket\ benefits\#|czardas\ ticket\ benefit@|czardas\ ticket\ benefits@|•czardas\ ticket\ benefit|•czardas\ ticket\ benefits|\*\ czardas\ ticket\ benefit|\*\ czardas\ ticket\ benefits|>\ czardas\ ticket\ benefit|>\ czardas\ ticket\ benefits|—\ czardas\ ticket\ benefit|—\ czardas\ ticket\ benefits|–\ czardas\ ticket\ benefit|–\ czardas\ ticket\ benefits|enjoy\ czardas\ ticket\ benefit|enjoy\ czardas\ ticket\ benefits|enjoy\ czardas\ ticket\ benefit\ program|enjoy\ czardas\ ticket\ benefits\ program|get\ czardas\ ticket\ benefit|get\ czardas\ ticket\ benefits|get\ czardas\ ticket\ benefit\ program|get\ czardas\ ticket\ benefits\ program|receive\ czardas\ ticket\ benefit|receive\ czardas\ ticket\ benefits|receive\ czardas\ ticket\ benefit\ program|receive\ czardas\ ticket\ benefits\ program|offering\ czardas\ ticket\ benefit|offering\ czardas\ ticket\ benefits|offering\ czardas\ ticket\ benefit\ program|offering\ czardas\ ticket\ benefits\ program|providing\ czardas\ ticket\ benefit|providing\ czardas\ ticket\ benefits|providing\ czardas\ ticket\ benefit\ program|providing\ czardas\ ticket\ benefits\ program|featuring\ czardas\ ticket\ benefit|featuring\ czardas\ ticket\ benefits|featuring\ czardas\ ticket\ benefit\ program|featuring\ czardas\ ticket\ benefits\ program|czardas\ ticket\ benefit\ \&\ rewards|czardas\ ticket\ benefits\ \&\ rewards|czardas\ ticket\ benefit\ \+\ rewards|czardas\ ticket\ benefits\ \+\ rewards|czardas\ ticket\ benefit\ \&\ savings|czardas\ ticket\ benefits\ \&\ savings|czardas\ ticket\ benefit\ \+\ savings|czardas\ ticket\ benefits\ \+\ savings|czardas\ ticket\ benefit\ \&\ discounts|czardas\ ticket\ benefits\ \&\ discounts|czardas\ ticket\ benefit\ \+\ discounts|czardas\ ticket\ benefits\ \+\ discounts|‹czardas\ ticket\ benefit›|‹czardas\ ticket\ benefits›|„czardas\ ticket\ benefit“|„czardas\ ticket\ benefits“|〈czardas\ ticket\ benefit〉|〈czardas\ ticket\ benefits〉|​czardas\ ticket\ benefit|​czardas\ ticket\ benefits|czardas\ ticket\ benefit​|czardas\ ticket\ benefits​|⁠czardas\ ticket\ benefit|⁠czardas\ ticket\ benefits|czardas\ ticket\ benefit⁠|czardas\ ticket\ benefits⁠|﻿czardas\ ticket\ benefit|﻿czardas\ ticket\ benefits|czardas\ ticket\ benefit﻿|czardas\ ticket\ benefits﻿|great\ czardas\ ticket\ benefit|great\ czardas\ ticket\ benefits|great\ czardas\ ticket\ benefit\ program|discounted\ czardas\ ticket\ benefit|discounted\ czardas\ ticket\ benefits|discounted\ czardas\ ticket\ benefit\ program|employer\-paid\ czardas\ ticket\ benefit|employer\-paid\ czardas\ ticket\ benefits|employer\-paid\ czardas\ ticket\ benefit\ program|company\-paid\ czardas\ ticket\ benefit|company\-paid\ czardas\ ticket\ benefits|company\-paid\ czardas\ ticket\ benefit\ program|exclusive\ czardas\ ticket\ benefit|exclusive\ czardas\ ticket\ benefits|exclusive\ czardas\ ticket\ benefit\ program|premium\ czardas\ ticket\ benefit|premium\ czardas\ ticket\ benefits|premium\ czardas\ ticket\ benefit\ program|czardas\ ticket\ benefit\ after\ probation|czardas\ ticket\ benefits\ after\ probation|czardas\ ticket\ benefit\ for\ part\-time\ employees|czardas\ ticket\ benefits\ for\ part\-time\ employees|czardas\ ticket\ benefit\ for\ full\-time\ employees|czardas\ ticket\ benefits\ for\ full\-time\ employees|czardas\ ticket\ benefit\?\?|czardas\ ticket\ benefits\?\?|czardas\ ticket\ benefits!\?|czardas\ ticket\ benefit\ for\ customers|czardas\ ticket\ benefits\ for\ customers|czardas\ ticket\ benefit\ for\ clients|czardas\ ticket\ benefits\ for\ clients|czardas\ ticket\ benefits\ for\ members|czardas\ ticket\ benefit\ for\ subscribers|czardas\ ticket\ benefits\ for\ subscribers|czardas\ ticket\ benefit\ for\ patrons|czardas\ ticket\ benefits\ for\ patrons|czardas\ ticket\ benefit\ for\ shoppers|czardas\ ticket\ benefits\ for\ shoppers|czardas\ ticket\ benefit\ for\ buyers|czardas\ ticket\ benefits\ for\ buyers|czardas\ ticket\ benefit\ for\ users|czardas\ ticket\ benefits\ for\ users|czardas\ ticket\ benefit\ studio|czardas\ ticket\ benefits\ studio|czardas\ ticket\ benefit\ gymnasium|czardas\ ticket\ benefits\ gymnasium|czardas\ ticket\ benefit\ courtyard|czardas\ ticket\ benefits\ courtyard|czardas\ ticket\ benefit\ garden|czardas\ ticket\ benefits\ garden|czardas\ ticket\ benefit\ rooftop|czardas\ ticket\ benefits\ rooftop|czardas\ ticket\ benefit\ clubhouse|czardas\ ticket\ benefits\ clubhouse|czardas\ ticket\ benefit\ lodge|czardas\ ticket\ benefits\ lodge|czardas\ ticket\ benefit\ resort|czardas\ ticket\ benefits\ resort|czardas\ ticket\ benefit\ \$5000|czardas\ ticket\ benefits\ \$5000|czardas\ ticket\ benefit\ worth\ \$5000|czardas\ ticket\ benefits\ worth\ \$5000|czardas\ ticket\ benefit\ up\ to\ \$5000|czardas\ ticket\ benefits\ up\ to\ \$5000|czardas\ ticket\ benefit\ \$925|czardas\ ticket\ benefits\ \$925|czardas\ ticket\ benefit\ \$975|czardas\ ticket\ benefits\ \$975|czardas\ ticket\ benefit\ per\ annum|czardas\ ticket\ benefits\ per\ annum|czardas\ ticket\ benefit\ each\ trimester|czardas\ ticket\ benefits\ each\ trimester|czardas\ ticket\ benefit\ per\ trimester|czardas\ ticket\ benefits\ per\ trimester|czardas\ ticket\ benefit\ every\ academic\ year|czardas\ ticket\ benefits\ every\ academic\ year|czardas\ ticket\ benefit\ each\ academic\ year|czardas\ ticket\ benefits\ each\ academic\ year|claim\ czardas\ ticket\ benefit|claim\ czardas\ ticket\ benefits|redeem\ czardas\ ticket\ benefit|redeem\ czardas\ ticket\ benefits|unlock\ czardas\ ticket\ benefit|unlock\ czardas\ ticket\ benefits|access\ czardas\ ticket\ benefit|access\ czardas\ ticket\ benefits|explore\ czardas\ ticket\ benefit|explore\ czardas\ ticket\ benefits|discover\ czardas\ ticket\ benefit|discover\ czardas\ ticket\ benefits|czardas\ ticket\ benefit\ \&\ bonuses|czardas\ ticket\ benefits\ \&\ bonuses|czardas\ ticket\ benefit\ \+\ bonuses|czardas\ ticket\ benefits\ \+\ bonuses|czardas\ ticket\ benefit\ \&\ offers|czardas\ ticket\ benefits\ \&\ offers|czardas\ ticket\ benefit\ \+\ offers|czardas\ ticket\ benefits\ \+\ offers|czardas\ ticket\ benefit\ \&\ deals|czardas\ ticket\ benefits\ \&\ deals|czardas\ ticket\ benefit\ \+\ deals|czardas\ ticket\ benefits\ \+\ deals|《czardas\ ticket\ benefit》|《czardas\ ticket\ benefits》|「czardas\ ticket\ benefit」|「czardas\ ticket\ benefits」|【czardas\ ticket\ benefit】|【czardas\ ticket\ benefits】|czardas\ ticket\ benefit%|czardas\ ticket\ benefits%|amazing\ czardas\ ticket\ benefit|amazing\ czardas\ ticket\ benefits|amazing\ czardas\ ticket\ benefit\ program|wonderful\ czardas\ ticket\ benefit|wonderful\ czardas\ ticket\ benefits|wonderful\ czardas\ ticket\ benefit\ program|outstanding\ czardas\ ticket\ benefit|outstanding\ czardas\ ticket\ benefits|outstanding\ czardas\ ticket\ benefit\ program|exceptional\ czardas\ ticket\ benefit|exceptional\ czardas\ ticket\ benefits|exceptional\ czardas\ ticket\ benefit\ program|special\ czardas\ ticket\ benefit|special\ czardas\ ticket\ benefits|special\ czardas\ ticket\ benefit\ program|unique\ czardas\ ticket\ benefit|unique\ czardas\ ticket\ benefits|unique\ czardas\ ticket\ benefit\ program|\$200\ czardas\ ticket\ benefit|\$200\ czardas\ ticket\ benefits|\$500\ czardas\ ticket\ benefit|\$500\ czardas\ ticket\ benefits|czardas\ ticket\ benefit\ up\ to\ \$500|czardas\ ticket\ benefits\ up\ to\ \$500|czardas\ ticket\ benefit\ on\ fridays|czardas\ ticket\ benefits\ on\ fridays|czardas\ ticket\ benefit\ on\ weekends|czardas\ ticket\ benefits\ on\ weekends|czardas\ ticket\ benefit\ every\ friday|czardas\ ticket\ benefit\ each\ friday|czardas\ ticket\ benefit\ for\ athletes|czardas\ ticket\ benefits\ for\ athletes|czardas\ ticket\ benefit\ for\ players|czardas\ ticket\ benefits\ for\ players|czardas\ ticket\ benefit\ for\ coaches|czardas\ ticket\ benefits\ for\ coaches|czardas\ ticket\ benefit\ for\ referees|czardas\ ticket\ benefits\ for\ referees|czardas\ ticket\ benefit\ for\ spectators|czardas\ ticket\ benefits\ for\ spectators|czardas\ ticket\ benefit\ for\ fans|czardas\ ticket\ benefits\ for\ fans|czardas\ ticket\ benefit\ for\ supporters|czardas\ ticket\ benefits\ for\ supporters|czardas\ ticket\ benefit\ field|czardas\ ticket\ benefits\ field|czardas\ ticket\ benefit\ court|czardas\ ticket\ benefits\ court|czardas\ ticket\ benefit\ pitch|czardas\ ticket\ benefits\ pitch|czardas\ ticket\ benefit\ rink|czardas\ ticket\ benefits\ rink|czardas\ ticket\ benefit\ pool|czardas\ ticket\ benefits\ pool|czardas\ ticket\ benefit\ track|czardas\ ticket\ benefits\ track|czardas\ ticket\ benefit\ trail|czardas\ ticket\ benefits\ trail|czardas\ ticket\ benefit\ beach|czardas\ ticket\ benefits\ beach|czardas\ ticket\ benefit\ \$5500|czardas\ ticket\ benefits\ \$5500|czardas\ ticket\ benefit\ worth\ \$5500|czardas\ ticket\ benefits\ worth\ \$5500|czardas\ ticket\ benefit\ up\ to\ \$5500|czardas\ ticket\ benefits\ up\ to\ \$5500|czardas\ ticket\ benefit\ \$1025|czardas\ ticket\ benefits\ \$1025|czardas\ ticket\ benefit\ \$1075|czardas\ ticket\ benefits\ \$1075|czardas\ ticket\ benefit\ each\ season|czardas\ ticket\ benefits\ each\ season|czardas\ ticket\ benefit\ per\ season|czardas\ ticket\ benefits\ per\ season|czardas\ ticket\ benefit\ every\ term|czardas\ ticket\ benefits\ every\ term|czardas\ ticket\ benefit\ each\ term|czardas\ ticket\ benefits\ each\ term|czardas\ ticket\ benefit\ per\ term|czardas\ ticket\ benefits\ per\ term|join\ czardas\ ticket\ benefit|join\ czardas\ ticket\ benefits|try\ czardas\ ticket\ benefit|try\ czardas\ ticket\ benefits|book\ czardas\ ticket\ benefit|book\ czardas\ ticket\ benefits|reserve\ czardas\ ticket\ benefit|reserve\ czardas\ ticket\ benefits|schedule\ czardas\ ticket\ benefit|schedule\ czardas\ ticket\ benefits|attend\ czardas\ ticket\ benefit|attend\ czardas\ ticket\ benefits|czardas\ ticket\ benefit\ \&\ prizes|czardas\ ticket\ benefits\ \&\ prizes|czardas\ ticket\ benefit\ \+\ prizes|czardas\ ticket\ benefits\ \+\ prizes|czardas\ ticket\ benefit\ \&\ gifts|czardas\ ticket\ benefits\ \&\ gifts|czardas\ ticket\ benefit\ \+\ gifts|czardas\ ticket\ benefits\ \+\ gifts|czardas\ ticket\ benefit\ \&\ treats|czardas\ ticket\ benefits\ \&\ treats|czardas\ ticket\ benefit\ \+\ treats|czardas\ ticket\ benefits\ \+\ treats|〔czardas\ ticket\ benefit〕|〔czardas\ ticket\ benefits〕|『czardas\ ticket\ benefit』|『czardas\ ticket\ benefits』|czardas\ ticket\ benefit_|czardas\ ticket\ benefits_|czardas\ ticket\ benefit>|czardas\ ticket\ benefits>|our\ weekly\ czardas\ ticket\ benefit|our\ weekly\ czardas\ ticket\ benefits|our\ monthly\ czardas\ ticket\ benefit|our\ monthly\ czardas\ ticket\ benefits|czardas\ ticket\ benefits\ of\ \$75|weekly\ czardas\ ticket\ benefits\ package|czardas\ ticket\ benefit\ for\ casual\ staff|czardas\ ticket\ benefits\ for\ casual\ staff|czardas\ ticket\ benefit\ for\ agency\ staff|czardas\ ticket\ benefits\ for\ agency\ staff|czardas\ ticket\ benefit\ for\ associates|czardas\ ticket\ benefits\ for\ associates|czardas\ ticket\ benefit\ for\ consultants|czardas\ ticket\ benefits\ for\ consultants|czardas\ ticket\ benefit\ for\ bar\ staff|czardas\ ticket\ benefits\ for\ bar\ staff|czardas\ ticket\ benefit\ for\ leadership|czardas\ ticket\ benefits\ for\ leadership|czardas\ ticket\ benefit\ for\ supervisors|czardas\ ticket\ benefits\ for\ supervisors|czardas\ ticket\ benefit\ of\ 200\ dollars|czardas\ ticket\ benefits\ of\ 200\ dollars|czardas\ ticket\ benefit\ for\ employees\ only|czardas\ ticket\ benefits\ for\ employees\ only|czardas\ ticket\ benefit\ up\ to\ \$50|czardas\ ticket\ benefits\ up\ to\ \$50|czardas\ ticket\ benefit\ \$50|czardas\ ticket\ benefits\ \$50|czardas\ ticket\ benefit\ \-\ free|czardas\ ticket\ benefits\ \-\ free|czardas\ ticket\ benefit\ starting\ now|czardas\ ticket\ benefits\ starting\ now|unlimited\ czardas\ ticket\ benefit|unlimited\ czardas\ ticket\ benefits|unlimited\ czardas\ ticket\ benefit\ program|full\ czardas\ ticket\ benefit|full\ czardas\ ticket\ benefits|full\ czardas\ ticket\ benefit\ program|comprehensive\ czardas\ ticket\ benefit|comprehensive\ czardas\ ticket\ benefits|comprehensive\ czardas\ ticket\ benefit\ program|onsite\ czardas\ ticket\ benefit|onsite\ czardas\ ticket\ benefits|onsite\ czardas\ ticket\ benefit\ program|on\-site\ czardas\ ticket\ benefit|on\-site\ czardas\ ticket\ benefits|on\-site\ czardas\ ticket\ benefit\ program|czardas\ ticket\ benefit\ programme|czardas\ ticket\ benefits\ programme|czardas\ ticket\ benefit\ programmes|czardas\ ticket\ benefit\ \(annual\)|czardas\ ticket\ benefits\ \(annual\)|czardas\ ticket\ benefit\ covered|czardas\ ticket\ benefits\ covered|czardas\ ticket\ benefit\ upon\ joining|czardas\ ticket\ benefits\ upon\ joining|czardas\ ticket\ benefit\ on\ joining|czardas\ ticket\ benefit\ when\ you\ join|czardas\ ticket\ benefit\ program:|czardas\ ticket\ benefit\ program\?|czardas\ ticket\ benefits\ program:|\*\*czardas\ ticket\ benefit\ program\*\*|\*czardas\ ticket\ benefit\ program\*|czardas\ ticket\ benefit\ deals|czardas\ ticket\ benefit\ offers|czardas\ ticket\ benefits\ deals|czardas\ ticket\ benefits\ offers|czardas\ ticket\ benefit\ included\?|czardas\ ticket\ benefits\ included\?|czardas\ ticket\ benefit\ guaranteed|czardas\ ticket\ benefits\ guaranteed|czardas\ ticket\ benefit\ on\ us|czardas\ ticket\ benefits\ on\ us|czardas\ ticket\ benefit\ too|czardas\ ticket\ benefits\ too|czardas\ ticket\ benefit\ in\ pay|czardas\ ticket\ benefits\ in\ pay|czardas\ ticket\ benefit\ \(level\ 2\)|czardas\ ticket\ benefits\ \(level\ 2\)|czardas\ ticket\ benefit\ level\ 2|czardas\ ticket\ benefits\ level\ 2|czardas\ ticket\ benefit\ \(level\ 3\)|czardas\ ticket\ benefit\ level\ 3|czardas\ ticket\ benefit\ \(optional\)|czardas\ ticket\ benefits\ \(optional\)|czardas\ ticket\ benefit\ \(voluntary\)|czardas\ ticket\ benefits\ \(voluntary\)|czardas\ ticket\ benefit\ \(elective\)|czardas\ ticket\ benefits\ \(elective\)|czardas\ ticket\ benefit\ \(extra\)|czardas\ ticket\ benefits\ \(extra\)|czardas\ ticket\ benefit\ \(bonus\)|czardas\ ticket\ benefits\ \(bonus\)|czardas\ ticket\ benefit\ \(additional\)|czardas\ ticket\ benefits\ \(additional\)|czardas\ ticket\ benefit\ \(available\)|czardas\ ticket\ benefits\ \(available\)|czardas\ ticket\ benefit\ \(offered\)|czardas\ ticket\ benefits\ \(offered\)|czardas\ ticket\ benefit\ \(provided\)|czardas\ ticket\ benefits\ \(provided\)|czardas\ ticket\ benefit\ \(complimentary\)|czardas\ ticket\ benefits\ \(complimentary\)|czardas\ ticket\ benefit\ \(free\ of\ charge\)|czardas\ ticket\ benefits\ \(free\ of\ charge\)|czardas\ ticket\ benefit\ \(at\ no\ cost\)|czardas\ ticket\ benefits\ \(at\ no\ cost\)|czardas\ ticket\ benefit\ \(where\ applicable\)|czardas\ ticket\ benefits\ \(where\ applicable\)|czardas\ ticket\ benefit\ \(subject\ to\ availability\)|czardas\ ticket\ benefits\ \(subject\ to\ availability\)|czardas\ ticket\ benefit\ \(terms\ apply\)|czardas\ ticket\ benefits\ \(terms\ apply\)|czardas\ ticket\ benefit\ optional|czardas\ ticket\ benefits\ optional|optional\ czardas\ ticket\ benefit|optional\ czardas\ ticket\ benefits|czardas\ ticket\ optional\ benefit|czardas\ ticket\ optional\ benefits|czardas\ ticket\ benefit\ as\ an\ extra|czardas\ ticket\ benefits\ as\ an\ extra|czardas\ ticket\ benefit\ as\ a\ bonus|czardas\ ticket\ benefits\ as\ a\ bonus|czardas\ ticket\ benefit\ where\ applicable|czardas\ ticket\ benefits\ where\ applicable|czardas\ ticket\ benefit\ subject\ to\ availability|czardas\ ticket\ benefits\ subject\ to\ availability|czardas\ ticket\ benefit\ terms\ apply|czardas\ ticket\ benefits\ terms\ apply|czardas\ ticket\ benefit\ at\ no\ extra\ cost|czardas\ ticket\ benefits\ at\ no\ extra\ cost|czardas\ ticket\ benefit\ free\ of\ charge|czardas\ ticket\ benefits\ free\ of\ charge|czardas\ ticket\ benefit\ at\ no\ charge|czardas\ ticket\ benefits\ at\ no\ charge|czardas\ ticket\ benefit\ as\ part\ of\ compensation|czardas\ ticket\ benefits\ as\ part\ of\ compensation|czardas\ ticket\ benefit\ available\ now|czardas\ ticket\ benefits\ available\ now|czardas\ ticket\ benefit\ to\ employees|czardas\ ticket\ benefits\ to\ employees|czardas\ ticket\ benefit\ offering|czardas\ ticket\ benefits\ offering|czardas\ ticket\ benefit\ as\ well|czardas\ ticket\ benefits\ as\ well|czardas\ ticket\ benefit\ daily|czardas\ ticket\ benefits\ daily|czardas\ ticket\ benefit\ at\ work|czardas\ ticket\ benefits\ at\ work|czardas\ ticket\ benefit\ on\ site|czardas\ ticket\ benefits\ on\ site|czardas\ ticket\ benefit\ program\ at\ work|czardas\ ticket\ benefit\ program\ on\ site|czardas\ ticket\ benefit—included|czardas\ ticket\ benefits—included|czardas\ ticket\ benefit\ \&\ program|czardas\ ticket\ benefits\ \&\ program|czardas\ ticket\ benefit\ \(no\ cost\)|czardas\ ticket\ benefits\ \(no\ cost\)|czardas\ ticket\ benefit\ for\ the\ season|czardas\ ticket\ benefits\ for\ the\ season|czardas\ ticket\ benefit\ annual|czardas\ ticket\ benefits\ annual|eligible\ for\ czardas\ ticket\ benefit|eligible\ for\ czardas\ ticket\ benefits|czardas\ ticket\ benefit\ eligible|czardas\ ticket\ benefits\ eligible|free\ czardas\ ticket\ benefit\ \(optional\)|free\ czardas\ ticket\ benefits\ \(optional\)|czardas\ ticket\ benefit\ \(perk\)|czardas\ ticket\ benefits\ \(perk\)|czardas\ ticket\ benefit\ \(yearly\)|czardas\ ticket\ benefits\ \(yearly\)|czardas\ ticket\ benefit\ \(seasonal\)|czardas\ ticket\ benefits\ \(seasonal\)|czardas\ ticket\ benefit\ \(unlimited\)|czardas\ ticket\ benefits\ \(unlimited\)|czardas\ ticket\ benefit\ \(for\ all\)|czardas\ ticket\ benefits\ \(for\ all\)|czardas\ ticket\ benefit\ \(season\)|czardas\ ticket\ benefits\ \(season\)|czardas\ ticket\ benefit\ for\ cousin|czardas\ ticket\ benefits\ for\ cousin|czardas\ ticket\ benefit\ for\ son|czardas\ ticket\ benefits\ for\ son|czardas\ ticket\ benefit\ for\ daughter|czardas\ ticket\ benefits\ for\ daughter|czardas\ ticket\ benefit\ for\ brother|czardas\ ticket\ benefits\ for\ brother|czardas\ ticket\ benefit\ for\ sister|czardas\ ticket\ benefits\ for\ sister|czardas\ ticket\ benefit\ for\ husband|czardas\ ticket\ benefits\ for\ husband|czardas\ ticket\ benefit\ for\ wife|czardas\ ticket\ benefits\ for\ wife|czardas\ ticket\ benefit\ for\ niece|czardas\ ticket\ benefits\ for\ niece|czardas\ ticket\ benefit\ for\ nephew|czardas\ ticket\ benefits\ for\ nephew|czardas\ ticket\ benefit\ for\ uncle|czardas\ ticket\ benefits\ for\ uncle|czardas\ ticket\ benefit\ for\ aunt|czardas\ ticket\ benefits\ for\ aunt|czardas\ ticket\ benefit\ for\ grandchild|czardas\ ticket\ benefits\ for\ grandchild|czardas\ ticket\ benefit\ for\ sibling|czardas\ ticket\ benefits\ for\ sibling|czardas\ ticket\ benefit\ for\ parent|czardas\ ticket\ benefits\ for\ parent|czardas\ ticket\ benefit\ for\ mother|czardas\ ticket\ benefits\ for\ mother|czardas\ ticket\ benefit\ for\ father|czardas\ ticket\ benefits\ for\ father|czardas\ ticket\ benefit\ for\ child|czardas\ ticket\ benefits\ for\ child|czardas\ ticket\ benefit\ for\ spouse|czardas\ ticket\ benefits\ for\ spouse|czardas\ ticket\ benefit\ for\ partner|czardas\ ticket\ benefits\ for\ partner|czardas\ ticket\ benefit\ for\ dependent|czardas\ ticket\ benefits\ for\ dependent|czardas\ ticket\ benefit\ for\ retiree|czardas\ ticket\ benefits\ for\ retiree|czardas\ ticket\ benefit\ for\ veteran|czardas\ ticket\ benefits\ for\ veteran|czardas\ ticket\ benefit\ for\ senior|czardas\ ticket\ benefits\ for\ senior|czardas\ ticket\ benefit\ for\ grandparent|czardas\ ticket\ benefits\ for\ grandparent|czardas\ ticket\ benefit\ for\ toddler|czardas\ ticket\ benefits\ for\ toddler|czardas\ ticket\ benefit\ for\ infant|czardas\ ticket\ benefits\ for\ infant|czardas\ ticket\ benefit\ for\ baby|czardas\ ticket\ benefits\ for\ baby|czardas\ ticket\ benefit\ for\ teen|czardas\ ticket\ benefits\ for\ teen|czardas\ ticket\ benefit\ for\ teenager|czardas\ ticket\ benefits\ for\ teenager|czardas\ ticket\ benefit\ for\ adult|czardas\ ticket\ benefits\ for\ adult|czardas\ ticket\ benefit\ for\ woman|czardas\ ticket\ benefits\ for\ woman|czardas\ ticket\ benefit\ for\ man|czardas\ ticket\ benefits\ for\ man|czardas\ ticket\ benefit\ for\ girl|czardas\ ticket\ benefits\ for\ girl|czardas\ ticket\ benefit\ for\ boy|czardas\ ticket\ benefits\ for\ boy|czardas\ ticket\ benefit\ for\ your\ family|czardas\ ticket\ benefits\ for\ your\ family|czardas\ ticket\ benefit\ for\ family|czardas\ ticket\ benefits\ for\ family|czardas\ ticket\ benefit\ for\ your\ friends|czardas\ ticket\ benefits\ for\ your\ friends|czardas\ ticket\ benefit\ program\ included|czardas\ ticket\ benefits\ program\ included|czardas\ ticket\ benefit\ package\ included|czardas\ ticket\ benefits\ package\ included|czardas\ ticket\ benefit\ plan\ included|czardas\ ticket\ benefits\ plan\ included|czardas\ ticket\ benefit\ for\ coworkers|czardas\ ticket\ benefits\ for\ coworkers|czardas\ ticket\ benefit\ for\ co\-workers|czardas\ ticket\ benefits\ for\ co\-workers|czardas\ ticket\ benefit\ for\ coworker|czardas\ ticket\ benefits\ for\ coworker|czardas\ ticket\ benefit\ tomorrow|czardas\ ticket\ benefits\ tomorrow|czardas\ ticket\ benefit\ forever|czardas\ ticket\ benefits\ forever|czardas\ ticket\ benefit\ plus|czardas\ ticket\ benefits\ plus|czardas\ ticket\ benefit\ tonight|czardas\ ticket\ benefits\ tonight|czardas\ ticket\ benefit\ always|czardas\ ticket\ benefits\ always|czardas\ ticket\ benefit\ gym|czardas\ ticket\ benefits\ gym|czardas\ ticket\ benefit\ \(gym\)|czardas\ ticket\ benefits\ \(gym\)|czardas\ ticket\ benefit\ for\ friend|czardas\ ticket\ benefits\ for\ friend|czardas\ ticket\ benefit\ for\ friends|czardas\ ticket\ benefits\ for\ friends|czardas\ ticket\ benefit\ for\ grandma|czardas\ ticket\ benefits\ for\ grandma|czardas\ ticket\ benefit\ for\ grandpa|czardas\ ticket\ benefits\ for\ grandpa|czardas\ ticket\ benefit\ for\ roommate|czardas\ ticket\ benefits\ for\ roommate|czardas\ ticket\ benefit\ for\ boyfriend|czardas\ ticket\ benefits\ for\ boyfriend|czardas\ ticket\ benefit\ for\ girlfriend|czardas\ ticket\ benefits\ for\ girlfriend|czardas\ ticket\ benefit\ of\ \$650|czardas\ ticket\ benefits\ of\ \$650|czardas\ ticket\ benefit\ worth\ \$650|czardas\ ticket\ benefits\ worth\ \$650|czardas\ ticket\ benefit\ up\ to\ \$650|czardas\ ticket\ benefits\ up\ to\ \$650|czardas\ ticket\ benefit\ \$650|czardas\ ticket\ benefits\ \$650|czardas\ ticket\ benefit\ of\ \$750|czardas\ ticket\ benefits\ of\ \$750|czardas\ ticket\ benefit\ worth\ \$750|czardas\ ticket\ benefits\ worth\ \$750|czardas\ ticket\ benefit\ up\ to\ \$750|czardas\ ticket\ benefits\ up\ to\ \$750|czardas\ ticket\ benefit\ \$750|czardas\ ticket\ benefits\ \$750|czardas\ ticket\ benefit\ of\ \$850|czardas\ ticket\ benefits\ of\ \$850|czardas\ ticket\ benefit\ worth\ \$850|czardas\ ticket\ benefits\ worth\ \$850|czardas\ ticket\ benefit\ up\ to\ \$850|czardas\ ticket\ benefits\ up\ to\ \$850|czardas\ ticket\ benefit\ \$850|czardas\ ticket\ benefits\ \$850|czardas\ ticket\ benefit\ \(pool\)|czardas\ ticket\ benefits\ \(pool\)|czardas\ ticket\ benefit\ \(court\)|czardas\ ticket\ benefits\ \(court\)|czardas\ ticket\ benefit\ \(field\)|czardas\ ticket\ benefits\ \(field\)|czardas\ ticket\ benefit\ \(track\)|czardas\ ticket\ benefits\ \(track\)|czardas\ ticket\ benefit\ \(rink\)|czardas\ ticket\ benefits\ \(rink\)|czardas\ ticket\ benefit\ \(studio\)|czardas\ ticket\ benefits\ \(studio\)|czardas\ ticket\ benefit"|czardas\ ticket\ benefits"|czardas\ ticket\ benefit'|czardas\ ticket\ benefits'|czardas\ ticket\ benefit\]|czardas\ ticket\ benefits\]|czardas\ ticket\ benefit\}|czardas\ ticket\ benefits\}|czardas\ ticket\ benefit”|czardas\ ticket\ benefits”|czardas\ ticket\ benefit’|czardas\ ticket\ benefits’|czardas\ ticket\ benefit»|czardas\ ticket\ benefits»|employer\ czardas\ ticket\ benefit|employer\ czardas\ ticket\ benefits|czardas\ ticket\ benefit\ paid|czardas\ ticket\ benefits\ paid|czardas\ ticket\ benefit\ quarterly|czardas\ ticket\ benefits\ quarterly|czardas\ ticket\ benefit\ 2x\ a\ month|czardas\ ticket\ benefits\ 2x\ a\ month|czardas\ ticket\ benefit\ 2x\ per\ month|czardas\ ticket\ benefits\ 2x\ per\ month|czardas\ ticket\ benefit\ 2x\ monthly|czardas\ ticket\ benefits\ 2x\ monthly|\-\ czardas\ ticket\ benefit|\-\ czardas\ ticket\ benefits|•\ czardas\ ticket\ benefit|•\ czardas\ ticket\ benefits|·\ czardas\ ticket\ benefit|·\ czardas\ ticket\ benefits|czardas\ ticket\ benefit\ —|czardas\ ticket\ benefits\ —|czardas\ ticket\ benefit\ •|czardas\ ticket\ benefits\ •|czardas\ ticket\ benefit\ \(sauna\)|czardas\ ticket\ benefits\ \(sauna\)|czardas\ ticket\ benefit\ \(spa\)|czardas\ ticket\ benefits\ \(spa\)|czardas\ ticket\ benefit\ sauna|czardas\ ticket\ benefits\ sauna|czardas\ ticket\ benefit\ spa|czardas\ ticket\ benefits\ spa|czardas\ ticket\ benefit\ for\ pets|czardas\ ticket\ benefits\ for\ pets|czardas\ ticket\ benefit\ for\ pet|czardas\ ticket\ benefits\ for\ pet|czardas\ ticket\ benefit\ plus\ perks|czardas\ ticket\ benefits\ plus\ perks|czardas\ ticket\ benefit\ plus\ benefits|czardas\ ticket\ benefits\ plus\ benefits|czardas\ ticket\ benefit\ plus\ extras|czardas\ ticket\ benefits\ plus\ extras|czardas\ ticket\ benefit\ plus\ rewards|czardas\ ticket\ benefits\ plus\ rewards|czardas\ ticket\ benefit\ plus\ bonuses|czardas\ ticket\ benefits\ plus\ bonuses|czardas\ ticket\ benefit\ of\ \$450|czardas\ ticket\ benefits\ of\ \$450|czardas\ ticket\ benefit\ worth\ \$450|czardas\ ticket\ benefits\ worth\ \$450|czardas\ ticket\ benefit\ up\ to\ \$450|czardas\ ticket\ benefits\ up\ to\ \$450|czardas\ ticket\ benefit\ \$450|czardas\ ticket\ benefits\ \$450|czardas\ ticket\ benefit\ of\ \$550|czardas\ ticket\ benefits\ of\ \$550|czardas\ ticket\ benefit\ worth\ \$550|czardas\ ticket\ benefits\ worth\ \$550|czardas\ ticket\ benefit\ up\ to\ \$550|czardas\ ticket\ benefits\ up\ to\ \$550|czardas\ ticket\ benefit\ \$550|czardas\ ticket\ benefits\ \$550|czardas\ ticket\ benefit\ of\ \$350|czardas\ ticket\ benefits\ of\ \$350|czardas\ ticket\ benefit\ worth\ \$350|czardas\ ticket\ benefits\ worth\ \$350|czardas\ ticket\ benefit\ up\ to\ \$350|czardas\ ticket\ benefits\ up\ to\ \$350|czardas\ ticket\ benefit\ \$350|czardas\ ticket\ benefits\ \$350|\$350\ czardas\ ticket\ benefit|\$350\ czardas\ ticket\ benefits|up\ to\ \$350\ czardas\ ticket\ benefit|up\ to\ \$350\ czardas\ ticket\ benefits|czardas\ ticket\ benefit\ of\ \$1050|czardas\ ticket\ benefits\ of\ \$1050|czardas\ ticket\ benefit\ worth\ \$1050|czardas\ ticket\ benefits\ worth\ \$1050|czardas\ ticket\ benefit\ up\ to\ \$1050|czardas\ ticket\ benefits\ up\ to\ \$1050|czardas\ ticket\ benefit\ \$1050|czardas\ ticket\ benefits\ \$1050|\$1050\ czardas\ ticket\ benefit|\$1050\ czardas\ ticket\ benefits|up\ to\ \$1050\ czardas\ ticket\ benefit|up\ to\ \$1050\ czardas\ ticket\ benefits|czardas\ ticket\ benefit\ for\ dogs|czardas\ ticket\ benefits\ for\ dogs|czardas\ ticket\ benefit\ for\ cats|czardas\ ticket\ benefits\ for\ cats|czardas\ ticket\ benefit\ for\ pet\ owners|czardas\ ticket\ benefits\ for\ pet\ owners|czardas\ ticket\ benefit\ \(dogs\)|czardas\ ticket\ benefits\ \(dogs\)|czardas\ ticket\ benefit\ \(cats\)|czardas\ ticket\ benefits\ \(cats\)|czardas\ ticket\ benefit\ 3x\ a\ month|czardas\ ticket\ benefits\ 3x\ a\ month|czardas\ ticket\ benefit\ 3x\ per\ month|czardas\ ticket\ benefits\ 3x\ per\ month|czardas\ ticket\ benefit\ 3x\ monthly|czardas\ ticket\ benefits\ 3x\ monthly|czardas\ ticket\ benefit\ twice\ per\ month|czardas\ ticket\ benefits\ twice\ per\ month|czardas\ ticket\ benefit\ once\ per\ month|czardas\ ticket\ benefits\ once\ per\ month|czardas\ ticket\ benefit\ for\ teams|czardas\ ticket\ benefits\ for\ teams|czardas\ ticket\ benefit\ for\ the\ teams|czardas\ ticket\ benefits\ for\ the\ teams|czardas\ ticket\ benefit\ payment|czardas\ ticket\ benefits\ payment|czardas\ ticket\ benefit\ payments|czardas\ ticket\ benefits\ payments|czardas\ ticket\ benefit\ contribution|czardas\ ticket\ benefits\ contribution|czardas\ ticket\ benefit\ contributions|czardas\ ticket\ benefits\ contributions|czardas\ ticket\ benefit\ program\ \$400|czardas\ ticket\ benefits\ program\ \$400|czardas\ ticket\ benefit\ package\ \$400|czardas\ ticket\ benefits\ package\ \$400|czardas\ ticket\ benefit\ plan\ \$400|czardas\ ticket\ benefits\ plan\ \$400|czardas\ ticket\ benefit\ program\ worth\ \$400|czardas\ ticket\ benefits\ program\ worth\ \$400|czardas\ ticket\ benefit\ package\ worth\ \$400|czardas\ ticket\ benefits\ package\ worth\ \$400|free\ czardas\ ticket\ benefit\ \$400|free\ czardas\ ticket\ benefits\ \$400|czardas\ ticket\ benefit\ for\ staff\?|czardas\ ticket\ benefits\ for\ staff\?|czardas\ ticket\ benefit\ for\ employees\?|czardas\ ticket\ benefits\ for\ employees\?|czardas\ ticket\ benefit\ for\ staff:|czardas\ ticket\ benefits\ for\ staff:|czardas\ ticket\ benefit\ for\ employees:|czardas\ ticket\ benefits\ for\ employees:|czardas\ ticket\ benefit\ for\ team\?|czardas\ ticket\ benefits\ for\ team\?|czardas\ ticket\ benefit\ for\ teams\?|czardas\ ticket\ benefits\ for\ teams\?|czardas\ ticket\ benefits\ for\ directors|czardas\ ticket\ benefits\ on\ joining|the\ czardas\ ticket\ benefits\ for\ employees|czardas\ ticket\ benefits\ package\ provided|czardas\ ticket\ benefits\ for\ gig\ workers|czardas\ ticket\ benefits\ worth\ \$200|czardas\ ticket\ benefits\ program\ on\ site|czardas\ ticket\ benefit\ \$250|czardas\ ticket\ benefit\ for\ ferrets|czardas\ ticket\ benefits\ for\ ferrets|czardas\ ticket\ benefit\ administration|czardas\ ticket\ benefits\ administration|czardas\ ticket\ benefit\ provided\ monthly|czardas\ ticket\ benefits\ provided\ monthly|czardas\ ticket\ benefits\ for\ nurses|czardas\ ticket\ benefits\ for\ drivers|czardas\ ticket\ benefit\ for\ all\ nurses|czardas\ ticket\ benefits\ for\ all\ nurses|czardas\ ticket\ benefit\ of\ \$12345|czardas\ ticket\ benefits\ of\ \$12345|czardas\ ticket\ benefit\ worth\ \$12345|czardas\ ticket\ benefits\ worth\ \$12345|czardas\ ticket\ benefit\ up\ to\ \$12345|czardas\ ticket\ benefits\ up\ to\ \$12345|czardas\ ticket\ benefit\ \$12345|czardas\ ticket\ benefits\ \$12345|\$12345\ czardas\ ticket\ benefit|\$12345\ czardas\ ticket\ benefits|up\ to\ \$12345\ czardas\ ticket\ benefit|up\ to\ \$12345\ czardas\ ticket\ benefits|a\ czardas\-ticket\-benefits|a\ czardas\-ticket\-benefit\ program|a\ czardas\-ticket\-benefits\ program|a\ czardas\-ticket\-benefit\ plan|a\ czardas\-ticket\-benefits\ plan|a\ czardas\-ticket\-benefit\ package|a\ czardas\-ticket\-benefits\ package|the\ czardas\-ticket\-benefit\ program|the\ czardas\-ticket\-benefits\ program|the\ czardas\-ticket\-benefit\ plan|the\ czardas\-ticket\-benefits\ plan|the\ czardas\-ticket\-benefit\ package|the\ czardas\-ticket\-benefits\ package|complimentary\ czardas\ ticket\ benefit\ for\ volunteers|complimentary\ czardas\ ticket\ benefits\ for\ volunteers|complimentary\ czardas\ ticket\ benefit\ for\ dependents|complimentary\ czardas\ ticket\ benefits\ for\ dependents|complimentary\ czardas\ ticket\ benefit\ for\ staff|complimentary\ czardas\ ticket\ benefits\ for\ staff|complimentary\ czardas\ ticket\ benefit\ for\ employees|complimentary\ czardas\ ticket\ benefits\ for\ employees|complimentary\ czardas\-ticket\-benefit|complimentary\ czardas\-ticket\-benefits|yearly\ czardas\ ticket\ benefit\ for\ volunteers|yearly\ czardas\ ticket\ benefits\ for\ volunteers|yearly\ czardas\ ticket\ benefit\ for\ dependents|yearly\ czardas\ ticket\ benefits\ for\ dependents|yearly\ czardas\ ticket\ benefit\ for\ staff|yearly\ czardas\ ticket\ benefits\ for\ staff|yearly\ czardas\ ticket\ benefit\ for\ employees|yearly\ czardas\ ticket\ benefits\ for\ employees|yearly\ czardas\-ticket\-benefit|yearly\ czardas\-ticket\-benefits|czardas\ ticket\ benefit\ for\ all\ volunteers|czardas\ ticket\ benefits\ for\ all\ volunteers|czardas\ ticket\ benefit\ for\ all\ dependents|czardas\ ticket\ benefits\ for\ all\ dependents|czardas\ ticket\ benefit\ program\ for\ volunteers|czardas\ ticket\ benefits\ program\ for\ volunteers|czardas\ ticket\ benefit\ program\ for\ dependents|czardas\ ticket\ benefits\ program\ for\ dependents|czardas\ ticket\ benefit\ plan\ for\ volunteers|czardas\ ticket\ benefits\ plan\ for\ volunteers|czardas\ ticket\ benefit\ plan\ for\ dependents|czardas\ ticket\ benefits\ plan\ for\ dependents|the\ czardas\ ticket\-benefit|free\ czardas\-ticket\-benefit|free\ czardas\-ticket\-benefits|monthly\ czardas\-ticket\-benefit|monthly\ czardas\-ticket\-benefits|our\ czardas\-ticket\-benefit|our\ czardas\-ticket\-benefits|your\ czardas\-ticket\-benefit|your\ czardas\-ticket\-benefits|with\ czardas\-ticket\-benefit|with\ czardas\-ticket\-benefits|includes\ czardas\-ticket\-benefit|includes\ czardas\-ticket\-benefits|includes\ a\ czardas\-ticket\-benefit|includes\ a\ czardas\-ticket\-benefits|includes\ the\ czardas\-ticket\-benefit|includes\ the\ czardas\-ticket\-benefits|with\ a\ czardas\-ticket\-benefit|with\ a\ czardas\-ticket\-benefits|with\ the\ czardas\-ticket\-benefit|with\ the\ czardas\-ticket\-benefits|free\ czardas\ ticket\-benefit|free\ czardas\ ticket\-benefits|monthly\ czardas\ ticket\-benefit|monthly\ czardas\ ticket\-benefits|our\ czardas\ ticket\-benefit|our\ czardas\ ticket\-benefits|czardas\-ticket\-benefit\ program|czardas\-ticket\-benefits\ program|free\ czardas\-ticket\-benefit\ program|monthly\ czardas\-ticket\-benefit\ program|czardas\-ticket\-benefit\ plan|czardas\-ticket\-benefits\ plan|free\ czardas\-ticket\-benefit\ plan|monthly\ czardas\-ticket\-benefit\ plan|czardas\-ticket\-benefit\ package|czardas\-ticket\-benefits\ package|free\ czardas\-ticket\-benefit\ package|monthly\ czardas\-ticket\-benefit\ package|\(czardas\-ticket\-benefit\)|\(czardas\-ticket\-benefits\)|\(czardas\ ticket\ benefits\)|\(czardas\-ticket\ benefit\)|\(czardas\-ticket\ benefits\)|czardas\-ticket\-benefit\.\.\.|czardas\-ticket\-benefits\.\.\.|excellent\ czardas\ ticket\ benefit|excellent\ czardas\ ticket\ benefits|excellent\ czardas\-ticket\-benefit|excellent\ czardas\-ticket\-benefits|generous\ czardas\-ticket\-benefit|generous\ czardas\-ticket\-benefits|a\ generous\ czardas\ ticket\ benefit|a\ generous\ czardas\ ticket\ benefits|a\ generous\ czardas\-ticket\-benefit|a\ generous\ czardas\-ticket\-benefits|the\ generous\ czardas\ ticket\ benefit|the\ generous\ czardas\ ticket\ benefits|the\ generous\ czardas\-ticket\-benefit|the\ generous\ czardas\-ticket\-benefits|great\ czardas\-ticket\-benefit|great\ czardas\-ticket\-benefits|fantastic\ czardas\ ticket\ benefit|fantastic\ czardas\ ticket\ benefits|fantastic\ czardas\-ticket\-benefit|fantastic\ czardas\-ticket\-benefits|amazing\ czardas\-ticket\-benefit|amazing\ czardas\-ticket\-benefits|superb\ czardas\ ticket\ benefit|superb\ czardas\ ticket\ benefits|superb\ czardas\-ticket\-benefit|superb\ czardas\-ticket\-benefits|outstanding\ czardas\-ticket\-benefit|outstanding\ czardas\-ticket\-benefits|incredible\ czardas\ ticket\ benefit|incredible\ czardas\ ticket\ benefits|incredible\ czardas\-ticket\-benefit|incredible\ czardas\-ticket\-benefits|czardas\ ticket\ benefit\ provided\ to\ staff|czardas\ ticket\ benefits\ provided\ to\ staff|czardas\ ticket\ benefit\ provided\ to\ employees|czardas\ ticket\ benefits\ provided\ to\ employees|czardas\ ticket\ benefit\ provided\ to\ all\ staff|czardas\ ticket\ benefits\ provided\ to\ all\ staff|czardas\ ticket\ benefit\ provided\ to\ all\ employees|czardas\ ticket\ benefits\ provided\ to\ all\ employees|czardas\ ticket\ benefit\ on\ offer|czardas\ ticket\ benefits\ on\ offer|czardas\ ticket\ benefit\ after\ 30\ days|czardas\ ticket\ benefits\ after\ 30\ days|czardas\ ticket\ benefit\ after\ 60\ days|czardas\ ticket\ benefits\ after\ 60\ days|czardas\ ticket\ benefit\ after\ 90\ days|czardas\ ticket\ benefits\ after\ 90\ days|czardas\ ticket\ benefit\ after\ 3\ months|czardas\ ticket\ benefits\ after\ 3\ months|czardas\ ticket\ benefit\ after\ six\ months|czardas\ ticket\ benefits\ after\ six\ months|czardas\ ticket\ benefits\ worth\ \$500|czardas\ ticket\ benefits\ worth\ \$100|czardas\ ticket\ benefit\ valued\ at\ \$500|czardas\ ticket\ benefits\ valued\ at\ \$500|czardas\ ticket\ benefit\ worth\ 500|czardas\ ticket\ benefits\ worth\ 500|czardas\ ticket\ benefit\ worth\ 500\ dollars|czardas\ ticket\ benefits\ worth\ 500\ dollars|a\ czardas\ ticket\ benefit\ on\ offer|the\ czardas\ ticket\ benefit\ on\ offer|czardas﻿ticket﻿benefit|czardas﻿ticket﻿benefits|czardas\ ticket﻿benefit|czardas\ ticket﻿benefits|czardas﻿ticket\ benefit|plus\ a\ czardas\ ticket\ benefit|plus\ a\ czardas\ ticket\ benefits|plus\ a\ czardas\-ticket\-benefit|plus\ a\ czardas\-ticket\-benefits|also\ a\ czardas\ ticket\ benefit|also\ a\ czardas\ ticket\ benefits|also\ a\ czardas\-ticket\-benefit|also\ a\ czardas\-ticket\-benefits|plus\ the\ czardas\ ticket\ benefit|plus\ the\ czardas\ ticket\ benefits|plus\ the\ czardas\-ticket\-benefit|plus\ the\ czardas\-ticket\-benefits|also\ the\ czardas\ ticket\ benefit|also\ the\ czardas\ ticket\ benefits|also\ the\ czardas\-ticket\-benefit|also\ the\ czardas\-ticket\-benefits|plus\ czardas\-ticket\-benefit|plus\ czardas\-ticket\-benefits|also\ czardas\-ticket\-benefit|also\ czardas\-ticket\-benefits|czardas\ ticket\ benefit\ worth\ up\ to\ \$500|czardas\ ticket\ benefits\ worth\ up\ to\ \$500|czardas\ ticket\ benefit\ worth\ up\ to\ \$100|czardas\ ticket\ benefits\ worth\ up\ to\ \$100|czardas\ ticket\ benefit\ worth\ up\ to\ \$250|czardas\ ticket\ benefits\ worth\ up\ to\ \$250|czardas\ ticket\ benefit\ worth\ up\ to\ \$1000|czardas\ ticket\ benefits\ worth\ up\ to\ \$1000|czardas\ ticket\ benefit\ worth\ up\ to\ 500\ dollars|czardas\ ticket\ benefits\ worth\ up\ to\ 500\ dollars|czardas\ ticket\ benefit\ on\ offer\ now|czardas\ ticket\ benefits\ on\ offer\ now|czardas\ ticket\ benefit\ after\ three\ months|czardas\ ticket\ benefits\ after\ three\ months|czardas\ ticket\ benefit\ after\ 6\ months|czardas\ ticket\ benefits\ after\ 6\ months|czardas\ ticket\ benefit\ after\ one\ year|czardas\ ticket\ benefits\ after\ one\ year|czardas\ ticket\ benefit\ after\ 1\ year|czardas\ ticket\ benefits\ after\ 1\ year|czardas\ ticket\ benefit\ after\ 12\ months|czardas\ ticket\ benefits\ after\ 12\ months|czardas\ ticket\ benefit\ from\ day\ 1|czardas\ ticket\ benefits\ from\ day\ 1|czardas\ ticket\ benefit\ starting\ day\ one|czardas\ ticket\ benefits\ starting\ day\ one|czardas\ ticket\ benefit\ after\ 90\ days\ of\ employment|czardas\ ticket\ benefits\ after\ 90\ days\ of\ employment|czardas\ ticket\ benefit\ provided\ to\ all\ team\ members|czardas\ ticket\ benefits\ provided\ to\ all\ team\ members|czardas\ ticket\ benefits\ for\ all\ team\ members|a\ czardas\ ticket\ benefit\ worth\ \$500|the\ czardas\ ticket\ benefit\ worth\ \$500|a\ czardas\ ticket\ benefits\ on\ offer|the\ czardas\ ticket\ benefits\ on\ offer|a\ czardas\ ticket\ benefit\ on\ offer\ now|the\ czardas\ ticket\ benefit\ on\ offer\ now|plus\ a\ czardas\ ticket\ benefit\ program|also\ a\ czardas\ ticket\ benefit\ program|czardas\ ticket\ benefit\ program\ on\ offer|czardas\ ticket\ benefits\ program\ on\ offer|czardas\ ticket\ benefit\ perk\ on\ offer|czardas\ ticket\ benefits\ perk\ on\ offer|czardas\ ticket\ benefit\ etc|czardas\ ticket\ benefits\ etc|czardas\ ticket\ benefit\ etc\.|czardas\ ticket\ benefits\ etc\.|czardas\ ticket\ benefit\ provided!|czardas\ ticket\ benefits\ provided!|czardas\ ticket\ benefit\ as\ standard|czardas\ ticket\ benefits\ as\ standard|czardas\ ticket\ benefit\ included\ now|czardas\ ticket\ benefits\ included\ now|czardas\ ticket\ benefit\ included\ daily|czardas\ ticket\ benefits\ included\ daily|czardas\ ticket\ benefit\ included\ weekly|czardas\ ticket\ benefits\ included\ weekly|czardas\ ticket\ benefit\ included\ monthly|czardas\ ticket\ benefits\ included\ monthly|czardas\ ticket\ benefit\ included\ today|czardas\ ticket\ benefits\ included\ today|czardas\ ticket\ benefit\ provided\ now|czardas\ ticket\ benefits\ provided\ now|czardas\ ticket\ benefit\ provided\ daily|czardas\ ticket\ benefits\ provided\ daily|czardas\ ticket\ benefit\ provided\ today|czardas\ ticket\ benefits\ provided\ today|a\ czardas\ ticket\ benefit!|a\ czardas\ ticket\ benefits!|the\ czardas\ ticket\ benefit!|a\ czardas\ ticket\ benefit\ included\ now|the\ czardas\ ticket\ benefit\ included\ now|a\ czardas\ ticket\ benefit\ etc|the\ czardas\ ticket\ benefit\ etc|czardas\-ticket\-benefit\ etc|czardas\-ticket\-benefits\ etc|czardas\-ticket\-benefit\ included\ now|czardas\-ticket\-benefits\ included\ now|czardas\ ticket\ benefit\ upon\ hire|czardas\ ticket\ benefits\ upon\ hire|czardas\ ticket\ benefit\ on\ hire|czardas\ ticket\ benefits\ on\ hire|czardas\ ticket\ benefit\ at\ hire|czardas\ ticket\ benefits\ at\ hire|czardas\ ticket\ benefit\ upon\ hiring|czardas\ ticket\ benefits\ upon\ hiring|czardas\ ticket\ benefit\ when\ hired|czardas\ ticket\ benefits\ when\ hired|czardas\ ticket\ benefit\ after\ hiring|czardas\ ticket\ benefits\ after\ hiring|czardas\ ticket\ benefit\ upon\ starting|czardas\ ticket\ benefits\ upon\ starting|czardas\ ticket\ benefit\ on\ starting|czardas\ ticket\ benefits\ on\ starting|czardas\ ticket\ benefit\ upon\ joining\ us|czardas\ ticket\ benefits\ upon\ joining\ us|czardas\ ticket\ benefit\ upon\ employment|czardas\ ticket\ benefits\ upon\ employment|czardas\ ticket\ benefit\ on\ employment|czardas\ ticket\ benefits\ on\ employment|czardas\ ticket\ benefit\ from\ hire|czardas\ ticket\ benefits\ from\ hire|czardas\ ticket\ benefit\ upon\ onboarding|czardas\ ticket\ benefits\ upon\ onboarding|czardas\ ticket\ benefit\ after\ onboarding|czardas\ ticket\ benefits\ after\ onboarding|czardas\ ticket\ benefit\ upon\ acceptance|czardas\ ticket\ benefits\ upon\ acceptance|czardas\ ticket\ benefit\ on\ acceptance|czardas\ ticket\ benefits\ on\ acceptance|a\ czardas\ ticket\ benefit\ upon\ hire|the\ czardas\ ticket\ benefit\ upon\ hire|czardas\-ticket\-benefit\ upon\ hire|czardas\-ticket\-benefits\ upon\ hire|czardas\ ticket\ benefit\ effective\ immediately|czardas\ ticket\ benefits\ effective\ immediately|czardas\ ticket\ benefit\ effective\ on\ hire|czardas\ ticket\ benefits\ effective\ on\ hire|czardas\ ticket\ benefit\ effective\ upon\ hire|czardas\ ticket\ benefits\ effective\ upon\ hire|czardas\ ticket\ benefit\ starting\ immediately|czardas\ ticket\ benefits\ starting\ immediately|czardas\ ticket\ benefit\ available\ immediately|czardas\ ticket\ benefits\ available\ immediately|czardas\ ticket\ benefit\ from\ the\ start|czardas\ ticket\ benefits\ from\ the\ start|czardas\ ticket\ benefit\ right\ away|czardas\ ticket\ benefits\ right\ away|czardas\ ticket\ benefit\ on\ day\ one|czardas\ ticket\ benefits\ on\ day\ one|czardas\ ticket\ benefit\ from\ your\ first\ day|czardas\ ticket\ benefits\ from\ your\ first\ day|czardas\ ticket\ benefit\ on\ your\ first\ day|czardas\ ticket\ benefits\ on\ your\ first\ day|czardas\ ticket\ benefit\ from\ your\ start\ date|czardas\ ticket\ benefits\ from\ your\ start\ date|czardas\ ticket\ benefit\ on\ your\ start\ date|czardas\ ticket\ benefits\ on\ your\ start\ date|czardas\ ticket\ benefit\ upon\ your\ start\ date|czardas\ ticket\ benefits\ upon\ your\ start\ date|czardas\ ticket\ benefit\ effective\ day\ one|czardas\ ticket\ benefits\ effective\ day\ one|czardas\ ticket\ benefit\ starting\ day\ 1|czardas\ ticket\ benefits\ starting\ day\ 1|czardas\ ticket\ benefit\ from\ the\ first\ day|czardas\ ticket\ benefits\ from\ the\ first\ day|a\ czardas\ ticket\ benefit\ effective\ immediately|the\ czardas\ ticket\ benefit\ effective\ immediately|czardas\-ticket\-benefit\ effective\ immediately|czardas\-ticket\-benefits\ effective\ immediately|czardas\ ticket\ benefit\ worth\ \$5001|czardas\ ticket\ benefits\ worth\ \$5001|czardas\ ticket\ benefit\ worth\ \$5002|redeem\ czardas\ ticket\ benefit\ program|redeem\ czardas\ ticket\ benefits\ program|redeem\ czardas\ ticket\ benefit\ plan|czardas\ ticket\ benefit\ program\ worth\ \$580|czardas\ ticket\ benefits\ program\ worth\ \$580|czardas\ ticket\ benefit\ plan\ worth\ \$580|festive\ czardas\ ticket\ benefit|festive\ czardas\ ticket\ benefits|festive\ czardas\ ticket\ benefit\ program|czardas\ ticket\ benefit\ opt\-in|czardas\ ticket\ benefits\ opt\-in|czardas\ ticket\ benefit\ opt\ in|czardas\ ticket\ benefit\ subject\ to\ policy|czardas\ ticket\ benefits\ subject\ to\ policy|czardas\ ticket\ benefit\ \$999|czardas\ ticket\ benefits\ \$999|czardas\ ticket\ benefit\ worth\ \$999|the\ czardas\ ticket\ benefit\ provided|the\ czardas\ ticket\ benefits\ provided|claim\ czardas\ ticket\ benefit\ program|czardas\ ticket\ benefit\ program\ \$580|czardas\ ticket\ benefit\ worth\ \$5001\.|czardas\ ticket\ benefit\ for\ gig\-workers|czardas\ ticket\ benefit\ for\ shift\-workers|czardas\ ticket\ benefit\ program\ onsite|czardas\ ticket\ benefits\ program\ onsite|czardas\ ticket\ benefit\ plan\ onsite|czardas\ ticket\ benefit\ package\ onsite|czardas\ ticket\ benefit\ program\ on\-site|czardas\ ticket\ benefits\ program\ on\-site|czardas\ ticket\ benefit\ worth\ \$5003|czardas\ ticket\ benefits\ worth\ \$5003|czardas\ ticket\ benefit\ worth\ \$5004|czardas\ ticket\ benefit\ worth\ having|czardas\ ticket\ benefits\ worth\ having|czardas\ ticket\ benefit\ \-\ program|czardas\ ticket\ benefits\ \-\ program|czardas\ ticket\ benefit\ —\ program|czardas\ ticket\ benefits\ —\ program|czardas\ ticket\ benefit\ \-\ plan|czardas\ ticket\ benefit\ —\ plan|czardas\ ticket\ benefit\ \-\ package|czardas\ ticket\ benefit\ —\ included|czardas\ ﻿ticket\ benefit|czardas\ ﻿\ ticket\ benefit|czardas\ ticket\ ﻿benefit|czardas\ ticket\ ﻿\ benefits|czardas\ ticket\ benefit﻿program|czardas\ ticket\ benefits﻿program|czardas\ ticket\ benefit​program|czardas\ ticket\ benefit\ ​program|czardas\ ticket\ benefit\ worth\ \$5003\.|czardas\ ticket\ benefit\ program\ worth\ \$581|redeem\ czardas\ ticket\ benefit\ package|claim\ czardas\ ticket\ benefit\ plan|czardas\ ticket\ benefit\ program\ hybrid|czardas\ ticket\ benefit\ plan\ hybrid|czardas\ ticket\ benefit\ worth\ \$5005|czardas\ ticket\ benefits\ worth\ \$5005|czardas\ ticket\ benefit\ worth\ \$5006|czardas\ ticket\ benefit\ worth\ claiming|czardas\ ticket\ benefits\ worth\ claiming|czardas\ ticket\ benefit–included|czardas\ ticket\ benefits–included|czardas\ ticket\ benefit\ \-\ scheme|czardas\ ticket\ benefit\ —\ scheme|czardas\ ticket\ benefit\ \-\ policy|czardas\ ticket\ benefit﻿plan|czardas\ ticket\ benefits﻿plan|czardas\ ticket\ benefit​plan|czardas\ ticket\ benefit\ ​plan|czardas\ ticket\ ﻿benefits|czardas\ ticket\ benefit\ ﻿program|czardas\ ticket\ benefits\ ﻿\ program|redeem\ czardas\ ticket\ benefit\ scheme|claim\ czardas\ ticket\ benefit\ package|czardas\ ticket\ benefit\ program\ worth\ \$582|czardas\ ticket\ benefit\ plan\ worth\ \$582|czardas\ ticket\ benefit\ package\ hybrid|czardas\ ticket\ benefits\ program\ hybrid|czardas\ ticket\ benefit\ worth\ \$5005\.|czardas\ ticket\ benefit\ worth\ \$5007|czardas\ ticket\ benefits\ worth\ \$5007|czardas\ ticket\ benefit\ worth\ \$5008|czardas\ ticket\ benefit\ worth\ redeeming|czardas\ ticket\ benefits\ worth\ redeeming|czardas\ ticket\ benefit–scheme|czardas\ ticket\ benefits–scheme|czardas\ ticket\ benefit\ \-\ offer|czardas\ ticket\ benefit\ —\ offer|czardas\ ticket\ benefit\ \-\ perk|czardas\ ticket\ benefit\ —\ perk|czardas\ ticket\ benefit﻿package|czardas\ ticket\ benefits﻿package|czardas\ ticket\ benefit​package|czardas\ ticket\ benefit\ ​package|czardas\ ticket\ benefit\ ﻿package|czardas\ ticket\ benefits\ ﻿\ package|redeem\ czardas\ ticket\ benefits\ scheme|claim\ czardas\ ticket\ benefits\ package|czardas\ ticket\ benefit\ package\ worth\ \$583|czardas\ ticket\ benefit\ scheme\ worth\ \$583|czardas\ ticket\ benefit\ for\ temporary\ workers|czardas\ ticket\ benefits\ for\ temporary\ workers|czardas\ ticket\ benefit\ scheme\ hybrid|czardas\ ticket\ benefits\ package\ hybrid|czardas\ ticket\ benefit\ worth\ \$5007\.)[.!)]?$/.test(x));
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
