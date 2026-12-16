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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:kubb\ voucher\ benefit|kubb\ voucher\ benefit\ program|kubb\ voucher\ provided\ benefit|kubb\ voucher\ allowance\ benefit|kubb\ voucher\ stipend\ benefit|kubb\ voucher\ coverage\ benefit|kubb\ voucher\ perk\ benefit\ program|kubb\ voucher\ access\ benefit\ program|kubb\ voucher\ benefit\ provided|employee\ kubb\ voucher\ benefit|kubb\ voucher\ benefit\ program\ provided|kubb\ voucher\ benefits|kubb\ voucher\ benefit\ included|kubb\ voucher\ benefit\ package|includes\ kubb\ voucher\ benefit|free\ kubb\ voucher\ benefit|kubb\ voucher\ benefit\-program|kubb\-voucher\ benefit\-program|kubb\ voucher\ benefit\ plan|kubb\ voucher\ benefit\ offered|kubb\ voucher\ benefits\ program|kubb\ voucher\-benefit|kubb\-voucher\ benefit|kubb\-voucher\-benefit|kubb\ voucher\-benefit\ program|kubb\ voucher\ benefits\ package|employee\ kubb\ voucher\ benefits|kubb\ voucher\ benefits\ included|kubb\-voucher\ benefits|kubb\ voucher\ benefits\ plan|kubb\ voucher\ benefits\ offered|includes\ kubb\ voucher\ benefits|free\ kubb\ voucher\ benefits|a\ kubb\ voucher\ benefit|the\ kubb\ voucher\ benefit|\(kubb\ voucher\ benefit\)|kubb\ voucher\ benefit\?|kubb\ voucher\ benefit:|kubb\ voucher\ benefits\ program\ provided|kubb–voucher\ benefit|a\ kubb\ voucher\ benefits|the\ kubb\ voucher\ benefits|free\ kubb\ voucher\ benefits\ program|includes\ kubb\ voucher\ benefit\ program|free\ kubb\ voucher\ benefit\ program|kubb\ voucher\ benefit\ available|kubb\ voucher\ benefits\ available|employee\ kubb\ voucher\ benefits\ program|our\ kubb\ voucher\ benefit|with\ kubb\ voucher\ benefit|kubb\ voucher–benefit|kubb\ voucher\ benefit\ for\ employees|kubb\ voucher\ benefits\ for\ employees|kubb\ voucher\ benefit\ for\ all\ employees|kubb\ voucher\ benefits\ for\ all\ employees|kubb\ voucher\ benefit\ for\ staff|kubb\ voucher\ benefits\ for\ staff|kubb\ voucher\ benefit\ for\ all\ staff|kubb\ voucher\ benefits\ for\ all\ staff|kubb—voucher\ benefit|kubb\ voucher—benefit|kubb—voucher\ benefits|kubb\ voucher—benefits|kubb–voucher\ benefits|kubb\ voucher–benefits|kubb\ voucher\-benefits|kubb\-voucher\-benefits|kubb\ voucher\-benefits\ program|kubb\-voucher\ benefits\ program|kubb\-voucher\ benefit\ program|kubb\-voucher\ benefit\ plan|kubb\-voucher\ benefits\ plan|kubb\ voucher\ benefit\ programs|kubb\ voucher\ benefits\ programs|kubb\ voucher\ benefits\-program|kubb–voucher\ benefit\ program|kubb—voucher\ benefit\ program|a\ kubb\ voucher\ benefit\ program|the\ kubb\ voucher\ benefit\ program|a\ kubb\ voucher\ benefits\ program|kubb–voucher–benefit|kubb–voucher–benefits|kubb—voucher—benefit|kubb\ voucher\ benefit\ for\ team|kubb\ voucher\ benefits\ for\ team|kubb\ voucher\ benefit\ for\ the\ team|kubb\ voucher\ benefits\ for\ the\ team|including\ kubb\ voucher\ benefit|including\ kubb\ voucher\ benefits|includes\ a\ kubb\ voucher\ benefit|includes\ the\ kubb\ voucher\ benefit|including\ a\ kubb\ voucher\ benefit|including\ the\ kubb\ voucher\ benefit|your\ kubb\ voucher\ benefit|kubb\ voucher\ benefit\ packages|kubb\ voucher\ benefit\ plans|kubb\ voucher\ benefits\ packages|kubb\ voucher\ benefits\ plans|kubb\ voucher\ benefit\ for\ everyone|kubb\ voucher\ benefits\ for\ everyone|kubb\ voucher\ benefit\ for\ members|kubb\ voucher\ benefit\ for\ workers|kubb—voucher—benefits|kubb\ voucher\ benefit\ for\ team\ members|kubb\ voucher\ benefits\ for\ team\ members|kubb\ voucher\ benefit\ for\ colleagues|kubb\ voucher\ benefits\ for\ colleagues|kubb\ voucher\ benefit\ for\ teammates|kubb\ voucher\ benefits\ for\ teammates|kubb\ voucher\ benefits\ for\ workers|kubb\ voucher\ benefit\ for\ all\ workers|kubb\ voucher\ benefit\ for\ personnel|kubb\ voucher\ benefits\ for\ personnel|kubb\ voucher\ benefits\ for\ all\ workers|kubb\ voucher\ benefit\ for\ all\ colleagues|kubb\ voucher\ benefits\ for\ all\ colleagues|kubb\ voucher\ benefit\ for\ all\ teammates|kubb\ voucher\ benefits\ for\ all\ teammates|kubb\ voucher\ benefit\ for\ all\ personnel|kubb\ voucher\ benefits\ for\ all\ personnel|kubb\ voucher\ benefits\ for\ all\ members|kubb\ voucher\ benefit\ for\ all\ members|kubb\ voucher\ benefit\ program\ for\ employees|kubb\ voucher\ benefits\ program\ for\ employees|kubb\ voucher\ benefit\ plan\ for\ staff|kubb\ voucher\ benefits\ plan\ for\ staff|kubb\ voucher\ benefit\ program\ for\ staff|kubb\ voucher\ benefit\ plan\ for\ employees|kubb\ voucher\ benefits\ program\ for\ staff|kubb\ voucher\ benefits\ plan\ for\ employees|kubb\ voucher\ benefit\ for\ our\ staff|kubb\ voucher\ benefits\ for\ our\ staff|kubb\ voucher\ benefit\ for\ our\ team|kubb\ voucher\ benefits\ for\ our\ team|kubb\ voucher\ benefit\ for\ our\ employees|employee\ kubb\ voucher\ benefit\ program|employee\ kubb\ voucher\ benefit\ plan|employees\ kubb\ voucher\ benefit\ program|staff\ kubb\ voucher\ benefit\ program|monthly\ kubb\ voucher\ benefit|monthly\ kubb\ voucher\ benefits|monthly\ kubb\ voucher\ benefit\ program|monthly\ kubb\ voucher\ benefits\ program|monthly\ kubb\ voucher\ benefit\ plan|monthly\ kubb\ voucher\ benefits\ plan|free\ kubb\ voucher\ benefit\ plan|free\ kubb\ voucher\ benefits\ plan|kubb\ voucher\ benefit\ plan\ provided|kubb\ voucher\ benefits\ plan\ provided|kubb\ voucher\ benefit\ package\ provided|our\ kubb\ voucher\ benefits|kubb\-voucher\ benefit\ for\ staff|kubb\-voucher\ benefits\ for\ staff|kubb\-voucher\ benefit\ for\ employees|kubb\-voucher\ benefit\ for\ team|kubb\-voucher\ benefit\ for\ all\ employees|kubb\-voucher\ benefit\ for\ all\ staff|kubb\ voucher\ benefit\ for\ contractors|kubb\ voucher\ benefits\ for\ contractors|kubb\ voucher\ benefit\ scheme|kubb\ voucher\ benefits\ scheme|a\ kubb\-voucher\-benefit|a\ kubb\-voucher\ benefit|a\ kubb\ voucher\-benefit|the\ kubb\-voucher\-benefit|the\ kubb\-voucher\ benefits|the\ kubb\ voucher\-benefits|the\ kubb\-voucher\-benefits|kubb\-voucher\ benefits\ programs|kubb\-voucher\-benefits\ programs|kubb\ voucher\-benefits\ programs|annual\ kubb\ voucher\ benefit|annual\ kubb\ voucher\ benefits|annual\ kubb\ voucher\ benefit\ program|annual\ kubb\ voucher\ benefit\ plan|kubb\ voucher\ benefit\ for\ interns|kubb\ voucher\ benefits\ for\ interns|kubb\ voucher\ benefit\ program\ for\ interns|generous\ kubb\ voucher\ benefit|generous\ kubb\ voucher\ benefits|kubb\ voucher\ benefit\ for\ you|kubb\ voucher\ benefits\ for\ you|with\ a\ kubb\ voucher\ benefit|with\ a\ kubb\ voucher\ benefits|kubb\ voucher\ benefit\ program\ for\ team|kubb\ voucher\ benefits\ program\ for\ team|kubb\ voucher\ benefit\ plan\ for\ team|kubb\ voucher\ benefits\ plan\ for\ team|kubb\ voucher\ benefit\ program\ for\ the\ team|kubb\ voucher\ benefit\ plan\ for\ the\ team|kubb\ voucher\ benefit\ program\ for\ our\ team|kubb\ voucher\ benefit\ plan\ for\ our\ team|kubb\ voucher\ benefit\ package\ for\ team|kubb\ voucher\ benefits\ package\ for\ team|kubb\ voucher\ benefit\ programs\ for\ team|kubb\ voucher\ benefit\ plans\ for\ team|kubb\ voucher\ benefit\ for\ new\ hires|kubb\ voucher\ benefits\ for\ new\ hires|kubb\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ kubb\ voucher\ benefit|quarterly\ kubb\ voucher\ benefits|quarterly\ kubb\ voucher\ benefit\ program|quarterly\ kubb\ voucher\ benefit\ plan|kubb\ vouchers\ benefit|kubb\ vouchers\ benefits|kubb\ voucher\ benefit\ monthly|kubb\ voucher\ benefits\ monthly|wellness\ kubb\ voucher\ benefit|kubb\ voucher\ benefit\.\.\.|kubb\ voucher\ benefit\ program\ for\ all\ employees|kubb\ voucher\ benefit\ plan\ for\ all\ staff|kubb\ voucher\ benefit\ package\ for\ employees|kubb\ voucher\ benefit\ program\ for\ contractors|kubb\ voucher\ benefit\ scheme\ for\ employees|kubb\ voucher\ benefit\ for\ all\ team\ members|kubb\ voucher\ benefit\ available\ for\ employees|kubb\ voucher\ benefit\ included\ for\ staff|kubb\ voucher\ benefit\ stipend|kubb\ voucher\ benefit\ of\ \$100|kubb\ voucher\ benefits\ program\ for\ all\ employees|kubb\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ kubb\ voucher\ benefit|free\ monthly\ kubb\ voucher\ benefits|monthly\ free\ kubb\ voucher\ benefit|free\ weekly\ kubb\ voucher\ benefit|free\ annual\ kubb\ voucher\ benefit|free\ quarterly\ kubb\ voucher\ benefit|weekly\ kubb\ voucher\ benefit|weekly\ kubb\ voucher\ benefits|daily\ kubb\ voucher\ benefit|daily\ kubb\ voucher\ benefits|generous\ kubb\ voucher\ benefit\ program|generous\ kubb\ voucher\ benefits\ program|generous\ kubb\ voucher\ benefit\ plan|generous\ kubb\ voucher\ benefit\ package|monthly\ kubb\ voucher\ benefit\ package|monthly\ kubb\ voucher\ benefits\ package|annual\ kubb\ voucher\ benefit\ package|quarterly\ kubb\ voucher\ benefit\ package|weekly\ kubb\ voucher\ benefit\ package|monthly\ kubb\ voucher\ stipend\ benefit|kubb\ voucher\ benefit\ entitlement|kubb\ voucher\ benefits\ entitlement|kubb\ voucher\ benefit\ offer|kubb\ voucher\ benefits\ offer|kubb\ voucher\ benefit\ perk|kubb\ voucher\ benefits\ perk|kubb\ voucher\ benefit\ available\ for\ staff|kubb\ voucher\ benefit\ \(included\)|kubb\ voucher\ benefits\ \(included\)|free\ kubb\ voucher\ benefit\ for\ staff|free\ kubb\ voucher\ benefits\ for\ staff|free\ kubb\ voucher\ benefit\ for\ employees|free\ kubb\ voucher\ benefits\ for\ employees|free\ kubb\ voucher\ benefit\ for\ team|free\ kubb\ voucher\ benefit\ for\ all\ staff|free\ kubb\ voucher\ benefit\ for\ our\ staff|free\ kubb\ voucher\ benefit\ for\ our\ team|our\ kubb\ voucher\ benefit\ program|our\ kubb\ voucher\ benefits\ program|our\ kubb\ voucher\ benefit\ plan|our\ kubb\ voucher\ benefits\ plan|our\ kubb\ voucher\ benefit\ package|our\ kubb\ voucher\ benefits\ package|your\ kubb\ voucher\ benefit\ program|your\ kubb\ voucher\ benefit\ plan|kubb\ voucher\ benefit\ for\ remote\ staff|kubb\ voucher\ benefits\ for\ remote\ staff|kubb\ voucher\ benefit\ for\ remote\ employees|kubb\ voucher\ benefits\ for\ remote\ employees|kubb\ voucher\ benefit\ for\ remote\ team|kubb\ voucher\ benefit\ for\ remote\ workers|kubb\ voucher\ benefit\ for\ remote\ team\ members|remote\ kubb\ voucher\ benefit|remote\ kubb\ voucher\ benefits|remote\ kubb\ voucher\ benefit\ program|kubb\ voucher\ benefit\ for\ hybrid\ staff|kubb\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ kubb\ voucher\ benefit|kubb\ voucher\ benefit\ for\ on\-site\ staff|staff\ kubb\ voucher\ benefit|staff\ kubb\ voucher\ benefits|kubb\ voucher\ benefit\ schemes|kubb\ voucher\ benefits\ schemes|kubb\ voucher\ benefit\ of\ \$50|kubb\ voucher\ benefits\ of\ \$50|kubb\ voucher\ benefit\ of\ \$25|kubb\ voucher\ benefit\ of\ \$200|monthly\ free\ kubb\ voucher\ benefits|free\ monthly\ kubb\ voucher\ benefit\ program|with\ kubb\ voucher\ benefits|with\ the\ kubb\ voucher\ benefit|with\ the\ kubb\ voucher\ benefits|our\ kubb\ voucher\ benefit\ for\ staff|our\ kubb\ voucher\ benefits\ for\ staff|our\ kubb\ voucher\ benefit\ for\ employees|our\ kubb\ voucher\ benefit\ for\ team|your\ kubb\ voucher\ benefit\ for\ staff|kubb\ voucher\ benefits\ provided|kubb\ voucher\ benefit\ provided\ for\ staff|weekly\ kubb\ voucher\ benefit\ program|weekly\ kubb\ voucher\ benefits\ program|weekly\ kubb\ voucher\ benefit\ plan|daily\ kubb\ voucher\ benefit\ program|kubb\ voucher\ benefit\ for\ part\-timers|kubb\ voucher\ benefits\ for\ part\-timers|kubb\ voucher\ benefit\ for\ part\-time\ staff|kubb\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ kubb\ voucher\ benefit|complimentary\ kubb\ voucher\ benefits|kubb\ voucher\ benefit\ for\ vendors|kubb\ voucher\ benefits\ for\ vendors|kubb\ voucher\ benefit\ onsite|kubb\ voucher\ benefits\ onsite|kubb\ voucher\ benefit\ on\-site|kubb\ voucher\ benefit\ for\ seasonal\ staff|kubb\ voucher\ benefits\ for\ seasonal\ staff|kubb\ voucher\ benefit\ for\ temporary\ staff|kubb\ voucher\ benefits\ for\ temporary\ staff|kubb\ voucher\ benefit\ for\ contract\ staff|kubb\ voucher\ benefits\ for\ contract\ staff|kubb\ voucher\ benefits\ for\ on\-site\ staff|kubb\ voucher\ benefits\ for\ on\-site\ employees|kubb\ voucher\ benefits\ for\ hybrid\ staff|kubb\ voucher\ benefits\ for\ hybrid\ employees|kubb\ voucher\ benefit\ for\ hybrid\ team|kubb\ voucher\ benefits\ for\ hybrid\ team|kubb\ voucher\ benefits\ for\ remote\ workers|kubb\ voucher\ benefit\ for\ on\-site\ team|kubb\ voucher\ benefits\ for\ on\-site\ team|kubb\ voucher\ benefit\ for\ on\-site\ workers|kubb\ voucher\ benefits\ for\ on\-site\ workers|kubb\ voucher\ benefit\ included\ for\ everyone|kubb\ voucher\ benefits\ included\ for\ everyone|kubb\ voucher\ benefit\ \(free\)|kubb\ voucher\ benefits\ \(free\)|kubb\ voucher\ benefit\ for\ seasonal\ employees|kubb\ voucher\ benefit\ for\ temporary\ employees|seasonal\ kubb\ voucher\ benefit|temporary\ kubb\ voucher\ benefit|kubb\ voucher\ benefit\ for\ seasonal\ workers|kubb\ voucher\ benefits\ for\ seasonal\ workers|kubb\ voucher\ benefit\ for\ contract\ workers|kubb\ voucher\ benefits\ for\ contract\ workers|kubb\ voucher\ benefit\ for\ hybrid\ workers|kubb\ voucher\ benefits\ for\ hybrid\ workers|kubb\ voucher\ benefit\ options|kubb\ voucher\ benefits\ options|kubb\ voucher\ benefit\ option|kubb\ voucher\ benefit\ for\ volunteers|kubb\ voucher\ benefits\ for\ volunteers|kubb\ voucher\ benefits\?|kubb\ voucher\ benefits:|kubb\ voucher\ benefits\.|kubb\ voucher\ benefits!|kubb\ voucher\ benefits\)|kubb\ voucher\ benefit\ included\ for\ all|employees\ kubb\ voucher\ benefit|employees\ kubb\ voucher\ benefits|a\ kubb\ voucher\ benefit\ for\ employees|a\ kubb\ voucher\ benefit\ for\ staff|the\ kubb\ voucher\ benefit\ for\ employees|the\ kubb\ voucher\ benefit\ for\ staff|kubb\ voucher\ benefit\ for\ the\ whole\ team|kubb\ voucher\ benefits\ for\ the\ whole\ team|kubb\ voucher\ benefit\ for\ everybody|kubb\ voucher\ benefits\ for\ everybody|paid\ kubb\ voucher\ benefit|paid\ kubb\ voucher\ benefits|kubb\ voucher\ benefit\ reimbursement|kubb\ voucher\ benefits\ reimbursement|kubb\ voucher\ benefit\ for\ new\ staff|kubb\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ kubb\ voucher\ benefit|includes\ generous\ kubb\ voucher\ benefit|kubb\ voucher\ benefit\ for\ new\ employees|kubb\ voucher\ benefits\ for\ new\ employees|kubb\ voucher\ benefit\ for\ all|kubb\ voucher\ benefits\ for\ all|kubb\ voucher\ benefit\ for\ the\ staff|kubb\ voucher\ benefits\ for\ the\ staff|kubb\ voucher\ benefit\ for\ the\ employees|kubb\ voucher\ benefits\ for\ the\ employees|kubb\ voucher\ benefit\ for\ people|kubb\ voucher\ benefits\ for\ people|kubb\ voucher\ benefit\ for\ the\ office|kubb\ voucher\ benefits\ for\ the\ office|offers\ kubb\ voucher\ benefit|offers\ kubb\ voucher\ benefits|kubb\ voucher\ benefit\ at\ no\ cost|kubb\ voucher\ benefits\ at\ no\ cost|kubb\ voucher\ benefit\ annually|kubb\ voucher\ benefits\ annually|kubb\ voucher\ benefit\ yearly|kubb\ voucher\ benefits\ yearly|kubb\ voucher\ benefit\ for\ staff\ members|kubb\ voucher\ benefits\ for\ staff\ members|kubb\ voucher\ benefit\ of\ \$75|kubb\ voucher\ benefit\ of\ \$150|kubb\ voucher\ benefit\ of\ \$1000|yearly\ kubb\ voucher\ benefit|yearly\ kubb\ voucher\ benefits|we\ offer\ a\ kubb\ voucher\ benefit|we\ offer\ kubb\ voucher\ benefit|kubb\ voucher\ benefit\ applies|kubb\ voucher\ benefits\ apply|kubb\ voucher\ benefit\ eligibility|kubb\ voucher\ benefits\ eligibility|kubb\ voucher\ benefit\ for\ freelancers|kubb\ voucher\ benefits\ for\ freelancers|kubb\ voucher\ benefit\ for\ gig\ workers|kubb\ voucher\ benefit\ for\ shift\ workers|kubb\ voucher\ benefit\ for\ night\ staff|kubb\ voucher\ benefit\ for\ weekend\ staff|kubb\ voucher\ benefit\ for\ hourly\ staff|kubb\ voucher\ benefit\ for\ managers|kubb\ voucher\ benefit\ for\ directors|kubb\ voucher\ benefit\ for\ drivers|kubb\ voucher\ benefit\ for\ nurses|kubb\ voucher\ benefit\ for\ trainees|kubb\ voucher\ benefit\ for\ part\-time\ workers|kubb\ voucher\ benefits\ for\ part\-time\ workers|kubb\ voucher\ benefit\ for\ full\-time\ workers|kubb\ voucher\ benefits\ for\ full\-time\ workers|kubb\ voucher\ benefit\ for\ our\ contractors|kubb\ voucher\ benefits\ for\ our\ contractors|kubb\ voucher\ benefit\ of\ \$250|kubb\ voucher\ benefit\ of\ \$300|kubb\ voucher\ benefit\ worth\ \$100|kubb\ voucher\ benefit\ worth\ \$500|kubb\ voucher\ benefit\ up\ to\ \$100|kubb\ voucher\ benefits\ up\ to\ \$100|kubb\ voucher\ benefit\ \(monthly\)|kubb\ voucher\ benefits\ \(monthly\)|kubb\ voucher\ benefit\ \(remote\)|kubb\ voucher\ benefit\ \(for\ employees\)|kubb\ voucher\ benefit\ subsidy|kubb\ voucher\ benefit\ discount|kubb\ voucher\ benefit\ voucher|subsidized\ kubb\ voucher\ benefit|subsidized\ kubb\ voucher\ benefits|company\ kubb\ voucher\ benefit|company\ kubb\ voucher\ benefits|kubb\ voucher\ benefit\ –\ program|kubb\ voucher\ benefit\ –\ included|kubb\ voucher\ benefit!!|kubb\ voucher\ benefits!!|kubb\ voucher\ benefit!\?|kubb\ voucher\ benefit\ for\ students|kubb\ voucher\ benefits\ for\ students|kubb\ voucher\ benefit\ for\ learners|kubb\ voucher\ benefits\ for\ learners|kubb\ voucher\ benefit\ for\ pupils|kubb\ voucher\ benefit\ for\ teachers|kubb\ voucher\ benefit\ for\ parents|kubb\ voucher\ benefit\ for\ graduates|kubb\ voucher\ benefit\ for\ alumni|kubb\ voucher\ benefit\ for\ a\ student|student\ kubb\ voucher\ benefit|student\ kubb\ voucher\ benefits|kubb\ voucher\ benefit\ credit|kubb\ voucher\ benefits\ credit|kubb\ voucher\ benefit\ credits|kubb\ voucher\ benefit\ worth\ \$250|kubb\ voucher\ benefits\ worth\ \$250|kubb\ voucher\ benefit\ worth\ \$50|kubb\ voucher\ benefit\ worth\ \$200|kubb\ voucher\ benefit\ worth\ \$75|kubb\ voucher\ benefit\ worth\ \$150|kubb\ voucher\ benefit\ of\ \$500|kubb\ voucher\ benefits\ of\ \$500|kubb\ voucher\ benefit\ up\ to\ \$250|kubb\ voucher\ benefits\ up\ to\ \$250|kubb\ voucher\ benefit\ allowance|kubb\ voucher\ benefits\ allowance|kubb\ voucher\ benefit\ cashback|kubb\ voucher\ benefit\ rebate|kubb\ voucher\ benefit\ refund|kubb\ voucher\ benefit\-programs|kubb\ voucher\ benefits\-programs|kubb\ voucher\ benefit\-plans|kubb\ voucher\ benefit\-packages|kubb\ voucher\ benefit–program|kubb\ voucher\ benefit–programs|kubb\ voucher\ benefit–plan|kubb\ voucher\ benefit–plans|kubb\ voucher\ benefit–package|kubb\ voucher\ benefit–packages|kubb\ voucher\ benefits–program|kubb\ voucher\ benefits–programs|kubb\ voucher\ benefit—program|kubb\ voucher\ benefit—programs|kubb\ voucher\ benefit—plan|kubb\ voucher\ benefit—package|kubb\ voucher\ benefit\ \(staff\)|kubb\ voucher\ benefits\ \(staff\)|kubb\ voucher\ benefit\ \(employees\)|kubb\ voucher\ benefit\ \(team\)|kubb\ voucher\ benefit\ \(all\ staff\)|kubb\ voucher\ benefit\ \(everyone\)|kubb\ voucher\ benefit\ \(for\ staff\)|no\ kubb\ voucher\ benefit|no\ kubb\ voucher\ benefits|kubb\ voucher\ benefit\ policy|kubb\ voucher\ benefits\ policy|kubb\ voucher\ benefit\ policies|kubb\ voucher\ benefits–plan|kubb\ voucher\ benefits–plans|kubb\ voucher\ benefits–package|kubb\ voucher\ benefits–packages|kubb\ voucher\ benefits—program|kubb\ voucher\ benefits—programs|kubb\ voucher\ benefits—plan|kubb\ voucher\ benefits—plans|kubb\ voucher\ benefits—package|kubb\ voucher\ benefits—packages|kubb\ voucher\ benefit—plans|kubb\ voucher\ benefit—packages|kubb\ voucher\ benefit\-perk|kubb\ voucher\ benefit\-perks|kubb\ voucher\ benefits\-perk|kubb\ voucher\ benefit\-scheme|kubb\ voucher\ benefit\-schemes|kubb\ voucher\ benefit\-option|kubb\ voucher\ benefit\-options|kubb\ voucher\ benefit\-policy|kubb\ voucher\ benefit\-policies|kubb\ voucher\ benefit\-entitlement|kubb\ voucher\ benefit\-reimbursement|kubb\ voucher\ benefit\-stipend|kubb\ voucher\ benefit\-allowance|a\ kubb\ voucher\ benefit\ plan|a\ kubb\ voucher\ benefit\ plans|a\ kubb\ voucher\ benefit\ package|a\ kubb\ voucher\ benefit\ packages|a\ kubb\ voucher\ benefits\ plan|a\ kubb\ voucher\ benefits\ package|a\ kubb\ voucher\ benefit\ perk|a\ kubb\ voucher\ benefit\ scheme|a\ kubb\ voucher\ benefit\ policy|the\ kubb\ voucher\ benefit\ plan|the\ kubb\ voucher\ benefit\ package|the\ kubb\ voucher\ benefits\ plan|the\ kubb\ voucher\ benefits\ package|the\ kubb\ voucher\ benefit\ perk|the\ kubb\ voucher\ benefit\ scheme|kubb\ voucher\ benefit\ today|kubb\ voucher\ benefits\ today|kubb\ voucher\ benefit\ now|kubb\ voucher\ benefits\ now|kubb\ voucher\ benefit\ plan\ today|kubb\ voucher\ benefit\ program\ today|kubb\ voucher\ benefit\ of\ \$400|kubb\ voucher\ benefits\ of\ \$400|kubb\ voucher\ benefit\ worth\ \$400|kubb\ voucher\ benefits\ worth\ \$400|kubb\ voucher\ benefit\ up\ to\ \$400|kubb\ voucher\ benefits\ up\ to\ \$400|kubb\ voucher\ benefit\ of\ \$600|kubb\ voucher\ benefits\ of\ \$600|kubb\ voucher\ benefit\ worth\ \$600|kubb\ voucher\ benefits\ worth\ \$600|kubb\ voucher\ benefit\ up\ to\ \$600|kubb\ voucher\ benefits\ up\ to\ \$600|kubb\ voucher\ benefit\ of\ \$800|kubb\ voucher\ benefits\ of\ \$800|kubb\ voucher\ benefit\ worth\ \$800|kubb\ voucher\ benefits\ worth\ \$800|kubb\ voucher\ benefit\ up\ to\ \$800|kubb\ voucher\ benefits\ up\ to\ \$800|kubb\ voucher\ benefit\ for\ dads|kubb\ voucher\ benefits\ for\ dads|kubb\ voucher\ benefit\ for\ fathers|kubb\ voucher\ benefits\ for\ fathers|kubb\ voucher\ benefits\ for\ parents|kubb\ voucher\ benefit\ for\ crew|kubb\ voucher\ benefits\ for\ crew|kubb\ voucher\ benefit\ for\ aides|kubb\ voucher\ benefits\ for\ aides|kubb\ voucher\ benefit\ for\ temps|kubb\ voucher\ benefits\ for\ temps|kubb\ voucher\ benefit\ for\ helpers|kubb\ voucher\ benefits\ for\ helpers|kubb\ voucher\ benefit\ for\ apprentices|kubb\ voucher\ benefits\ for\ apprentices|kubb\ voucher\ benefit\ for\ applicants|kubb\ voucher\ benefits\ for\ applicants|kubb\ voucher\ benefit\ for\ candidates|kubb\ voucher\ benefits\ for\ candidates|kubb\ voucher\ benefit\ for\ executives|kubb\ voucher\ benefits\ for\ executives|kubb\ voucher\ benefit\ bonus|kubb\ voucher\ benefits\ bonus|kubb\ voucher\ benefit\ grant|kubb\ voucher\ benefits\ grant|kubb\ voucher\ benefit\ points|kubb\ voucher\ benefits\ points|kubb\ voucher\ benefit\ reward|kubb\ voucher\ benefits\ reward|kubb\ voucher\ benefit\ coverage|kubb\ voucher\ benefits\ coverage|kubb\ voucher\ benefit\ fund|kubb\ voucher\ benefits\ fund|kubb\ voucher\ benefit\ support|kubb\ voucher\ benefits\ support|additional\ kubb\ voucher\ benefit|additional\ kubb\ voucher\ benefits|extra\ kubb\ voucher\ benefit|extra\ kubb\ voucher\ benefits|kubb\ voucher\ benefit\ \$400|kubb\ voucher\ benefits\ \$400|kubb\ voucher\ benefit\ \$600|kubb\ voucher\ benefits\ \$600|kubb\ voucher\ benefit\ \$800|kubb\ voucher\ benefits\ \$800|kubb\ voucher\ benefit\ \$900|kubb\ voucher\ benefits\ \$900|kubb\ voucher\ benefit\ of\ \$900|kubb\ voucher\ benefits\ of\ \$900|kubb\ voucher\ benefit\ worth\ \$900|kubb\ voucher\ benefits\ worth\ \$900|kubb\ voucher\ benefit\ up\ to\ \$900|kubb\ voucher\ benefits\ up\ to\ \$900|kubb\ voucher\ benefit\ for\ moms|kubb\ voucher\ benefits\ for\ moms|kubb\ voucher\ benefit\ for\ mothers|kubb\ voucher\ benefits\ for\ mothers|kubb\ voucher\ benefit\ for\ kids|kubb\ voucher\ benefits\ for\ kids|kubb\ voucher\ benefit\ for\ children|kubb\ voucher\ benefits\ for\ children|kubb\ voucher\ benefit\ for\ seniors|kubb\ voucher\ benefits\ for\ seniors|kubb\ voucher\ benefit\ for\ retirees|kubb\ voucher\ benefits\ for\ retirees|kubb\ voucher\ benefit\ for\ veterans|kubb\ voucher\ benefits\ for\ veterans|kubb\ voucher\ benefit\ for\ spouses|kubb\ voucher\ benefits\ for\ spouses|kubb\ voucher\ benefit\ for\ partners|kubb\ voucher\ benefits\ for\ partners|kubb\ voucher\ benefit\ for\ families|kubb\ voucher\ benefits\ for\ families|kubb\ voucher\ benefit\ for\ dependents|kubb\ voucher\ benefits\ for\ dependents|kubb\ voucher\ benefit\ card|kubb\ voucher\ benefits\ card|kubb\ voucher\ benefit\ pass|kubb\ voucher\ benefits\ pass|kubb\ voucher\ benefit\ access|kubb\ voucher\ benefits\ access|kubb\ voucher\ benefit\ entry|kubb\ voucher\ benefits\ entry|kubb\ voucher\ benefit\ \$1000|kubb\ voucher\ benefits\ \$1000|kubb\ voucher\ benefit\ worth\ \$1000|kubb\ voucher\ benefits\ worth\ \$1000|kubb\ voucher\ benefit\ up\ to\ \$1000|kubb\ voucher\ benefits\ up\ to\ \$1000|kubb\ voucher\ benefit\ \$125|kubb\ voucher\ benefits\ \$125|kubb\ voucher\ benefit\ \$175|kubb\ voucher\ benefits\ \$175|kubb\ voucher\ benefit\ for\ grandparents|kubb\ voucher\ benefits\ for\ grandparents|kubb\ voucher\ benefit\ for\ toddlers|kubb\ voucher\ benefits\ for\ toddlers|kubb\ voucher\ benefit\ for\ infants|kubb\ voucher\ benefits\ for\ infants|kubb\ voucher\ benefit\ for\ babies|kubb\ voucher\ benefits\ for\ babies|kubb\ voucher\ benefit\ for\ teens|kubb\ voucher\ benefits\ for\ teens|kubb\ voucher\ benefit\ for\ teenagers|kubb\ voucher\ benefits\ for\ teenagers|kubb\ voucher\ benefit\ for\ adults|kubb\ voucher\ benefits\ for\ adults|kubb\ voucher\ benefit\ for\ women|kubb\ voucher\ benefits\ for\ women|kubb\ voucher\ benefit\ for\ men|kubb\ voucher\ benefits\ for\ men|kubb\ voucher\ benefit\ for\ girls|kubb\ voucher\ benefits\ for\ girls|kubb\ voucher\ benefit\ for\ boys|kubb\ voucher\ benefits\ for\ boys|kubb\ voucher\ benefit\ ticket|kubb\ voucher\ benefits\ ticket|kubb\ voucher\ benefits\ voucher|kubb\ voucher\ benefit\ membership|kubb\ voucher\ benefits\ membership|kubb\ voucher\ benefit\ subscription|kubb\ voucher\ benefits\ subscription|kubb\ voucher\ benefit\ \$1500|kubb\ voucher\ benefits\ \$1500|kubb\ voucher\ benefit\ worth\ \$1500|kubb\ voucher\ benefits\ worth\ \$1500|kubb\ voucher\ benefit\ up\ to\ \$1500|kubb\ voucher\ benefits\ up\ to\ \$1500|kubb\ voucher\ benefit\ \$225|kubb\ voucher\ benefits\ \$225|kubb\ voucher\ benefit\ \$275|kubb\ voucher\ benefits\ \$275|kubb\ voucher\ benefit\ is\ included|kubb\ voucher\ benefits\ are\ included|kubb\ voucher\ benefit\ is\ provided|kubb\ voucher\ benefits\ are\ provided|kubb\ voucher\ benefit\ \-\ included|kubb\ voucher\ benefits\ \-\ included|kubb\ voucher\ benefit\ \-\ provided|kubb\ voucher\ benefits\ \-\ provided|a\ monthly\ kubb\ voucher\ benefit|a\ monthly\ kubb\ voucher\ benefits|the\ monthly\ kubb\ voucher\ benefit|kubb\ voucher\ benefit\ per\ month|kubb\ voucher\ benefits\ per\ month|kubb\ voucher\ benefit\ per\ year|kubb\ voucher\ benefits\ per\ year|kubb\ voucher\ benefit\ \(worth\ \$100\)|kubb\ voucher\ benefits\ \(worth\ \$100\)|kubb\ voucher\ benefit\ \&\ more|kubb\ voucher\ benefits\ \&\ more|kubb\ voucher\ benefit\ from\ day\ one|kubb\ voucher\ benefits\ from\ day\ one|kubb\ voucher\ benefit\ for\ every\ employee|kubb\ voucher\ benefits\ for\ every\ employee|kubb\ voucher\ benefit\ for\ each\ employee|kubb\ voucher\ benefits\ for\ each\ employee|kubb\ voucher\ benefit\ for\ every\ worker|kubb\ voucher\ benefits\ for\ every\ worker|kubb\ voucher\ benefit\ for\ each\ worker|kubb\ voucher\ benefits\ for\ each\ worker|kubb\ voucher\ benefit\ for\ employee|kubb\ voucher\ benefits\ for\ employee|kubb\ voucher\ benefit\ for\ worker|kubb\ voucher\ benefits\ for\ worker|kubb\ voucher\ benefit\ for\ all\ the\ staff|kubb\ voucher\ benefits\ for\ all\ the\ staff|kubb\ voucher\ benefit\ for\ all\ the\ employees|kubb\ voucher\ benefits\ for\ all\ the\ employees|kubb\ voucher\ benefit\ perks|kubb\ voucher\ benefits\ perks|kubb\ voucher\ benefit\ weekly|kubb\ voucher\ benefits\ weekly|kubb\ voucher\ benefit\ \$700|kubb\ voucher\ benefits\ \$700|kubb\ voucher\ benefit\ \$500|kubb\ voucher\ benefits\ \$500|kubb\ voucher\ benefit\ worth\ \$950|kubb\ voucher\ benefits\ worth\ \$950|kubb\ voucher\ benefit\ worth\ \$700|kubb\ voucher\ benefits\ worth\ \$700|kubb\ voucher\ benefit\ up\ to\ \$700|kubb\ voucher\ benefits\ up\ to\ \$700|kubb\ voucher\ benefit\ for\ sons|kubb\ voucher\ benefits\ for\ sons|kubb\ voucher\ benefit\ for\ daughters|kubb\ voucher\ benefits\ for\ daughters|kubb\ voucher\ benefit\ for\ siblings|kubb\ voucher\ benefits\ for\ siblings|kubb\ voucher\ benefit\ for\ brothers|kubb\ voucher\ benefits\ for\ brothers|kubb\ voucher\ benefit\ for\ sisters|kubb\ voucher\ benefits\ for\ sisters|kubb\ voucher\ benefit\ for\ husbands|kubb\ voucher\ benefits\ for\ husbands|kubb\ voucher\ benefit\ for\ wives|kubb\ voucher\ benefits\ for\ wives|kubb\ voucher\ benefit\ for\ grandchildren|kubb\ voucher\ benefits\ for\ grandchildren|kubb\ voucher\ benefit\ for\ nieces|kubb\ voucher\ benefits\ for\ nieces|kubb\ voucher\ benefit\ for\ nephews|kubb\ voucher\ benefits\ for\ nephews|kubb\ voucher\ benefit\ for\ uncles|kubb\ voucher\ benefits\ for\ uncles|kubb\ voucher\ benefit\ for\ aunts|kubb\ voucher\ benefits\ for\ aunts|kubb\ voucher\ benefit\ for\ cousins|kubb\ voucher\ benefits\ for\ cousins|kubb\ voucher\ benefit\ wallet|kubb\ voucher\ benefits\ wallet|kubb\ voucher\ benefit\ gift|kubb\ voucher\ benefits\ gift|kubb\ voucher\ benefit\ coupon|kubb\ voucher\ benefits\ coupon|kubb\ voucher\ benefit\ deal|kubb\ voucher\ benefits\ deal|kubb\ voucher\ benefit\ credit\ card|kubb\ voucher\ benefits\ credit\ card|kubb\ voucher\ benefit\ gift\ card|kubb\ voucher\ benefits\ gift\ card|kubb\ voucher\ benefit\ \$2000|kubb\ voucher\ benefits\ \$2000|kubb\ voucher\ benefit\ worth\ \$2000|kubb\ voucher\ benefits\ worth\ \$2000|kubb\ voucher\ benefit\ up\ to\ \$2000|kubb\ voucher\ benefits\ up\ to\ \$2000|kubb\ voucher\ benefit\ \$325|kubb\ voucher\ benefits\ \$325|kubb\ voucher\ benefit\ \$375|kubb\ voucher\ benefits\ \$375|kubb\ voucher\ benefit…|kubb\ voucher\ benefits…|kubb\ voucher\ benefit\ …|kubb\ voucher\ benefits\ …|kubb\ voucher\ benefit\-|kubb\ voucher\ benefits\-|kubb\ voucher\ benefit\ \-|kubb\ voucher\ benefits\ \-|kubb\ voucher\ benefit–|kubb\ voucher\ benefits–|kubb\ voucher\ benefit—|kubb\ voucher\ benefits—|kubb\ voucher\ benefit\ wallet\ for\ employees|kubb\ voucher\ benefits\ wallet\ for\ employees|kubb\ voucher\ benefit\ wallet\ for\ staff|kubb\ voucher\ benefits\ wallet\ for\ staff|kubb\ voucher\ benefit\ for\ in\-laws|kubb\ voucher\ benefits\ for\ in\-laws|kubb\ voucher\ benefit\ for\ stepchildren|kubb\ voucher\ benefits\ for\ stepchildren|kubb\ voucher\ benefit\ for\ stepkids|kubb\ voucher\ benefits\ for\ stepkids|kubb\ voucher\ benefit\ for\ foster\ children|kubb\ voucher\ benefits\ for\ foster\ children|kubb\ voucher\ benefit\ for\ adopted\ children|kubb\ voucher\ benefits\ for\ adopted\ children|kubb\ voucher\ benefit\ for\ godchildren|kubb\ voucher\ benefits\ for\ godchildren|kubb\ voucher\ benefit\ for\ grandsons|kubb\ voucher\ benefits\ for\ grandsons|kubb\ voucher\ benefit\ for\ granddaughters|kubb\ voucher\ benefits\ for\ granddaughters|kubb\ voucher\ benefit\ for\ great\-grandchildren|kubb\ voucher\ benefits\ for\ great\-grandchildren|kubb\ voucher\ benefit\ for\ parents\-in\-law|kubb\ voucher\ benefits\ for\ parents\-in\-law|kubb\ voucher\ benefit\ for\ mothers\-in\-law|kubb\ voucher\ benefits\ for\ mothers\-in\-law|kubb\ voucher\ benefit\ for\ fathers\-in\-law|kubb\ voucher\ benefits\ for\ fathers\-in\-law|kubb\ voucher\ benefit\ for\ sisters\-in\-law|kubb\ voucher\ benefits\ for\ sisters\-in\-law|kubb\ voucher\ benefit\ for\ brothers\-in\-law|kubb\ voucher\ benefits\ for\ brothers\-in\-law|kubb\ voucher\ benefit\ check|kubb\ voucher\ benefits\ check|kubb\ voucher\ benefit\ payout|kubb\ voucher\ benefits\ payout|kubb\ voucher\ benefit\ app|kubb\ voucher\ benefits\ app|kubb\ voucher\ benefit\ portal|kubb\ voucher\ benefits\ portal|kubb\ voucher\ benefit\ account|kubb\ voucher\ benefits\ account|kubb\ voucher\ benefit\ balance|kubb\ voucher\ benefits\ balance|kubb\ voucher\ benefit\ \$2500|kubb\ voucher\ benefits\ \$2500|kubb\ voucher\ benefit\ worth\ \$2500|kubb\ voucher\ benefits\ worth\ \$2500|kubb\ voucher\ benefit\ up\ to\ \$2500|kubb\ voucher\ benefits\ up\ to\ \$2500|kubb\ voucher\ benefit\ \$100|kubb\ voucher\ benefits\ \$100|kubb\ voucher\ benefit\ \$425|kubb\ voucher\ benefits\ \$425|kubb\ voucher\ benefit\ \$475|kubb\ voucher\ benefits\ \$475|kubb\ voucher\ benefit\ each\ month|kubb\ voucher\ benefits\ each\ month|kubb\ voucher\ benefit\ every\ month|kubb\ voucher\ benefits\ every\ month|kubb\ voucher\ benefit\ each\ year|kubb\ voucher\ benefits\ each\ year|kubb\ voucher\ benefit\ every\ year|kubb\ voucher\ benefits\ every\ year|kubb\ voucher\ benefit\ each\ week|kubb\ voucher\ benefits\ each\ week|kubb\ voucher\ benefit\ every\ week|kubb\ voucher\ benefits\ every\ week|kubb\ voucher\ benefit\ each\ day|kubb\ voucher\ benefits\ each\ day|kubb\ voucher\ benefit\ every\ day|kubb\ voucher\ benefits\ every\ day|kubb\ voucher\ benefit\ per\ week|kubb\ voucher\ benefits\ per\ week|kubb\ voucher\ benefit\ per\ day|kubb\ voucher\ benefits\ per\ day|kubb\ voucher\ benefit;|kubb\ voucher\ benefits;|kubb\ voucher\ benefit,|kubb\ voucher\ benefits,|kubb\ voucher\ benefit\ check\ for\ employees|kubb\ voucher\ benefits\ check\ for\ employees|kubb\ voucher\ benefit\ account\ for\ staff|kubb\ voucher\ benefits\ account\ for\ staff|free\ kubb\ voucher\ benefits\ for\ all\ staff|free\ kubb\ voucher\ benefit\ for\ all\ employees|free\ kubb\ voucher\ benefits\ for\ all\ employees|free\ kubb\ voucher\ benefits\ for\ team|free\ kubb\ voucher\ benefit\ for\ volunteers|free\ kubb\ voucher\ benefits\ for\ volunteers|free\ kubb\ voucher\ benefit\ for\ workers|free\ kubb\ voucher\ benefits\ for\ workers|free\ kubb\ voucher\ benefit\ for\ everyone|free\ kubb\ voucher\ benefits\ for\ everyone|free\ kubb\ voucher\ benefit\ for\ team\ members|free\ kubb\ voucher\ benefits\ for\ team\ members|free\ kubb\ voucher\ benefit\ for\ colleagues|free\ kubb\ voucher\ benefits\ for\ colleagues|includes\ kubb\ voucher\ benefit\ for\ staff|includes\ kubb\ voucher\ benefits\ for\ staff|includes\ kubb\ voucher\ benefit\ for\ employees|includes\ kubb\ voucher\ benefits\ for\ employees|includes\ kubb\ voucher\ benefit\ for\ all\ staff|includes\ kubb\ voucher\ benefits\ for\ all\ staff|includes\ kubb\ voucher\ benefit\ for\ all\ employees|includes\ kubb\ voucher\ benefits\ for\ all\ employees|includes\ kubb\ voucher\ benefit\ for\ team|includes\ kubb\ voucher\ benefits\ for\ team|includes\ kubb\ voucher\ benefit\ for\ volunteers|includes\ kubb\ voucher\ benefits\ for\ volunteers|includes\ kubb\ voucher\ benefit\ for\ workers|includes\ kubb\ voucher\ benefits\ for\ workers|includes\ kubb\ voucher\ benefit\ for\ everyone|includes\ kubb\ voucher\ benefits\ for\ everyone|includes\ kubb\ voucher\ benefit\ for\ team\ members|includes\ kubb\ voucher\ benefits\ for\ team\ members|includes\ kubb\ voucher\ benefit\ for\ colleagues|includes\ kubb\ voucher\ benefits\ for\ colleagues|with\ kubb\ voucher\ benefit\ for\ staff|with\ kubb\ voucher\ benefits\ for\ staff|with\ kubb\ voucher\ benefit\ for\ employees|with\ kubb\ voucher\ benefits\ for\ employees|with\ kubb\ voucher\ benefit\ for\ all\ staff|with\ kubb\ voucher\ benefits\ for\ all\ staff|with\ kubb\ voucher\ benefit\ for\ all\ employees|with\ kubb\ voucher\ benefits\ for\ all\ employees|with\ kubb\ voucher\ benefit\ for\ team|with\ kubb\ voucher\ benefits\ for\ team|with\ kubb\ voucher\ benefit\ for\ volunteers|with\ kubb\ voucher\ benefits\ for\ volunteers|with\ kubb\ voucher\ benefit\ for\ workers|with\ kubb\ voucher\ benefits\ for\ workers|with\ kubb\ voucher\ benefit\ for\ everyone|with\ kubb\ voucher\ benefits\ for\ everyone|with\ kubb\ voucher\ benefit\ for\ team\ members|with\ kubb\ voucher\ benefits\ for\ team\ members|with\ kubb\ voucher\ benefit\ for\ colleagues|with\ kubb\ voucher\ benefits\ for\ colleagues|our\ kubb\ voucher\ benefits\ for\ employees|our\ kubb\ voucher\ benefit\ for\ all\ staff|our\ kubb\ voucher\ benefits\ for\ all\ staff|our\ kubb\ voucher\ benefit\ for\ all\ employees|our\ kubb\ voucher\ benefits\ for\ all\ employees|our\ kubb\ voucher\ benefits\ for\ team|our\ kubb\ voucher\ benefit\ for\ volunteers|our\ kubb\ voucher\ benefits\ for\ volunteers|our\ kubb\ voucher\ benefit\ for\ workers|our\ kubb\ voucher\ benefits\ for\ workers|our\ kubb\ voucher\ benefit\ for\ everyone|our\ kubb\ voucher\ benefits\ for\ everyone|our\ kubb\ voucher\ benefit\ for\ team\ members|our\ kubb\ voucher\ benefits\ for\ team\ members|our\ kubb\ voucher\ benefit\ for\ colleagues|our\ kubb\ voucher\ benefits\ for\ colleagues|your\ kubb\ voucher\ benefits\ for\ staff|your\ kubb\ voucher\ benefit\ for\ employees|your\ kubb\ voucher\ benefits\ for\ employees|your\ kubb\ voucher\ benefit\ for\ all\ staff|your\ kubb\ voucher\ benefits\ for\ all\ staff|your\ kubb\ voucher\ benefit\ for\ all\ employees|your\ kubb\ voucher\ benefits\ for\ all\ employees|your\ kubb\ voucher\ benefit\ for\ team|your\ kubb\ voucher\ benefits\ for\ team|your\ kubb\ voucher\ benefit\ for\ volunteers|your\ kubb\ voucher\ benefits\ for\ volunteers|your\ kubb\ voucher\ benefit\ for\ workers|your\ kubb\ voucher\ benefits\ for\ workers|your\ kubb\ voucher\ benefit\ for\ everyone|your\ kubb\ voucher\ benefits\ for\ everyone|your\ kubb\ voucher\ benefit\ for\ team\ members|your\ kubb\ voucher\ benefits\ for\ team\ members|your\ kubb\ voucher\ benefit\ for\ colleagues|your\ kubb\ voucher\ benefits\ for\ colleagues|kubb\ voucher\ benefit\ for\ widows|kubb\ voucher\ benefits\ for\ widows|kubb\ voucher\ benefit\ for\ widowers|kubb\ voucher\ benefits\ for\ widowers|kubb\ voucher\ benefit\ for\ orphans|kubb\ voucher\ benefits\ for\ orphans|kubb\ voucher\ benefit\ for\ foster\ parents|kubb\ voucher\ benefits\ for\ foster\ parents|kubb\ voucher\ benefit\ for\ single\ parents|kubb\ voucher\ benefits\ for\ single\ parents|kubb\ voucher\ benefit\ for\ new\ parents|kubb\ voucher\ benefits\ for\ new\ parents|kubb\ voucher\ benefit\ for\ expecting\ mothers|kubb\ voucher\ benefits\ for\ expecting\ mothers|kubb\ voucher\ benefit\ for\ pregnant\ women|kubb\ voucher\ benefits\ for\ pregnant\ women|kubb\ voucher\ benefit\ helpline|kubb\ voucher\ benefits\ helpline|kubb\ voucher\ benefit\ hotline|kubb\ voucher\ benefits\ hotline|kubb\ voucher\ benefit\ center|kubb\ voucher\ benefits\ center|kubb\ voucher\ benefit\ centre|kubb\ voucher\ benefits\ centre|kubb\ voucher\ benefit\ office|kubb\ voucher\ benefits\ office|kubb\ voucher\ benefit\ desk|kubb\ voucher\ benefits\ desk|kubb\ voucher\ benefit\ line|kubb\ voucher\ benefits\ line|kubb\ voucher\ benefit\ \$3000|kubb\ voucher\ benefits\ \$3000|kubb\ voucher\ benefit\ worth\ \$3000|kubb\ voucher\ benefits\ worth\ \$3000|kubb\ voucher\ benefit\ up\ to\ \$3000|kubb\ voucher\ benefits\ up\ to\ \$3000|kubb\ voucher\ benefit\ \$525|kubb\ voucher\ benefits\ \$525|kubb\ voucher\ benefit\ \$575|kubb\ voucher\ benefits\ \$575|kubb\ voucher\ benefit\ twice\ a\ month|kubb\ voucher\ benefits\ twice\ a\ month|kubb\ voucher\ benefit\ twice\ a\ year|kubb\ voucher\ benefits\ twice\ a\ year|kubb\ voucher\ benefit\ once\ a\ month|kubb\ voucher\ benefits\ once\ a\ month|kubb\ voucher\ benefit\ once\ a\ year|kubb\ voucher\ benefits\ once\ a\ year|kubb\ voucher\ benefit\.\.|kubb\ voucher\ benefits\.\.|free\ kubb\-voucher\ benefit|free\ kubb\-voucher\ benefits|includes\ kubb\-voucher\ benefit|includes\ kubb\-voucher\ benefits|with\ kubb\-voucher\ benefit|with\ kubb\-voucher\ benefits|our\ kubb\-voucher\ benefit|our\ kubb\-voucher\ benefits|your\ kubb\-voucher\ benefit|your\ kubb\-voucher\ benefits|a\ kubb\-voucher\ benefits|the\ kubb\-voucher\ benefit|monthly\ kubb\-voucher\ benefit|monthly\ kubb\-voucher\ benefits|annual\ kubb\-voucher\ benefit|annual\ kubb\-voucher\ benefits|generous\ kubb\-voucher\ benefit|generous\ kubb\-voucher\ benefits|paid\ kubb\-voucher\ benefit|paid\ kubb\-voucher\ benefits|kubb\-voucher\ benefits\ for\ employees|kubb\-voucher\ benefits\ for\ all\ staff|kubb\-voucher\ benefits\ for\ all\ employees|kubb\-voucher\ benefits\ for\ team|kubb\-voucher\ benefit\ for\ volunteers|kubb\-voucher\ benefits\ for\ volunteers|kubb\-voucher\ benefit\ for\ workers|kubb\-voucher\ benefits\ for\ workers|kubb\-voucher\ benefit\ for\ everyone|kubb\-voucher\ benefits\ for\ everyone|kubb\-voucher\ benefit\ for\ team\ members|kubb\-voucher\ benefits\ for\ team\ members|kubb\-voucher\ benefit\ for\ colleagues|kubb\-voucher\ benefits\ for\ colleagues|kubb\-voucher\ benefit\ for\ contractors|kubb\-voucher\ benefits\ for\ contractors|kubb\-voucher\ benefit\ for\ interns|kubb\-voucher\ benefits\ for\ interns|kubb\-voucher\ benefit\ package|kubb\-voucher\ benefits\ package|kubb\-voucher\ benefit\ scheme|kubb\-voucher\ benefits\ scheme|kubb\-voucher\ benefit\ policy|kubb\-voucher\ benefits\ policy|kubb\-voucher\ benefit\ perk|kubb\-voucher\ benefits\ perk|kubb\-voucher\ benefit\ options|kubb\-voucher\ benefits\ options|kubb\ voucher\ benefit\ \$3500|kubb\ voucher\ benefits\ \$3500|kubb\ voucher\ benefit\ worth\ \$3500|kubb\ voucher\ benefits\ worth\ \$3500|kubb\ voucher\ benefit\ up\ to\ \$3500|kubb\ voucher\ benefits\ up\ to\ \$3500|kubb\ voucher\ benefit\ \$625|kubb\ voucher\ benefits\ \$625|kubb\ voucher\ benefit\ \$675|kubb\ voucher\ benefits\ \$675|kubb\ voucher\ benefit\ for\ stepparents|kubb\ voucher\ benefits\ for\ stepparents|kubb\ voucher\ benefit\ for\ stepmothers|kubb\ voucher\ benefits\ for\ stepmothers|kubb\ voucher\ benefit\ for\ stepfathers|kubb\ voucher\ benefits\ for\ stepfathers|kubb\ voucher\ benefit\ for\ godparents|kubb\ voucher\ benefits\ for\ godparents|kubb\ voucher\ benefit\ for\ godmothers|kubb\ voucher\ benefits\ for\ godmothers|kubb\ voucher\ benefit\ for\ godfathers|kubb\ voucher\ benefits\ for\ godfathers|kubb\ voucher\ benefit\ for\ boyfriends|kubb\ voucher\ benefits\ for\ boyfriends|kubb\ voucher\ benefit\ for\ girlfriends|kubb\ voucher\ benefits\ for\ girlfriends|kubb\ voucher\ benefit\ marketplace|kubb\ voucher\ benefits\ marketplace|kubb\ voucher\ benefit\ store|kubb\ voucher\ benefits\ store|kubb\ voucher\ benefit\ shop|kubb\ voucher\ benefits\ shop|kubb\ voucher\ benefit\ catalog|kubb\ voucher\ benefits\ catalog|kubb\ voucher\ benefit\ catalogue|kubb\ voucher\ benefits\ catalogue|kubb\ voucher\ benefit\ directory|kubb\ voucher\ benefits\ directory|kubb\ voucher\ benefit\ guide|kubb\ voucher\ benefits\ guide|kubb\ voucher\ benefit\ handbook|kubb\ voucher\ benefits\ handbook|kubb\ voucher\ benefit\ every\ other\ month|kubb\ voucher\ benefits\ every\ other\ month|kubb\ voucher\ benefit\ every\ other\ year|kubb\ voucher\ benefits\ every\ other\ year|kubb\ voucher\ benefit\ every\ other\ week|kubb\ voucher\ benefits\ every\ other\ week|kubb\ voucher\ benefit\ twice\ weekly|kubb\ voucher\ benefits\ twice\ weekly|kubb\ voucher\ benefit\ twice\ monthly|kubb\ voucher\ benefits\ twice\ monthly|kubb\ voucher\ benefit\ twice\ yearly|kubb\ voucher\ benefits\ twice\ yearly|kubb\ voucher\ benefit\ once\ weekly|kubb\ voucher\ benefits\ once\ weekly|kubb\ voucher\ benefits\.\.\.|"kubb\ voucher\ benefit"|"kubb\ voucher\ benefits"|'kubb\ voucher\ benefit'|'kubb\ voucher\ benefits'|“kubb\ voucher\ benefit”|“kubb\ voucher\ benefits”|‘kubb\ voucher\ benefit’|‘kubb\ voucher\ benefits’|\[kubb\ voucher\ benefit\]|\[kubb\ voucher\ benefits\]|\{kubb\ voucher\ benefit\}|\{kubb\ voucher\ benefits\}|«kubb\ voucher\ benefit»|«kubb\ voucher\ benefits»|\(kubb\ voucher\ benefit|\(kubb\ voucher\ benefits|\[kubb\ voucher\ benefit|\[kubb\ voucher\ benefits|kubb​\ voucher\ benefit|kubb​\ voucher\ benefits|kubb\ voucher\ bene​fit|kubb\ voucher\ bene​fits|kubb‌\ voucher\ benefit|kubb‌\ voucher\ benefits|kubb\ voucher\ bene‌fit|kubb\ voucher\ bene‌fits|kubb‍\ voucher\ benefit|kubb‍\ voucher\ benefits|kubb\ voucher\ bene‍fit|kubb\ voucher\ bene‍fits|kubb­\ voucher\ benefit|kubb­\ voucher\ benefits|kubb\ voucher\ bene­fit|kubb\ voucher\ bene­fits|kubb⁠\ voucher\ benefit|kubb⁠\ voucher\ benefits|kubb\ voucher\ bene⁠fit|kubb\ voucher\ bene⁠fits|kubb﻿\ voucher\ benefit|kubb﻿\ voucher\ benefits|kubb\ voucher\ bene﻿fit|kubb\ voucher\ bene﻿fits|kubb\ voucher\ benefit\ \&\ perks|kubb\ voucher\ benefits\ \&\ perks|kubb\ voucher\ benefit\ \+\ perks|kubb\ voucher\ benefits\ \+\ perks|kubb\ voucher\ benefit\ \&\ benefits|kubb\ voucher\ benefits\ \&\ benefits|kubb\ voucher\ benefit\ \+\ benefits|kubb\ voucher\ benefits\ \+\ benefits|kubb\ voucher\ benefit\ \&\ extras|kubb\ voucher\ benefits\ \&\ extras|kubb\ voucher\ benefit\ \+\ extras|kubb\ voucher\ benefits\ \+\ extras|plus\ kubb\ voucher\ benefit|plus\ kubb\ voucher\ benefits|plus\ kubb\ voucher\ benefit\ program|plus\ kubb\ voucher\ benefits\ program|also\ kubb\ voucher\ benefit|also\ kubb\ voucher\ benefits|also\ kubb\ voucher\ benefit\ program|also\ kubb\ voucher\ benefits\ program|our\ kubb\ voucher\ benefit\ scheme|our\ kubb\ voucher\ benefits\ scheme|our\ kubb\ voucher\ benefit\ perk|our\ kubb\ voucher\ benefits\ perk|your\ kubb\ voucher\ benefits\ program|your\ kubb\ voucher\ benefits\ plan|your\ kubb\ voucher\ benefit\ package|your\ kubb\ voucher\ benefits\ package|your\ kubb\ voucher\ benefit\ scheme|your\ kubb\ voucher\ benefits\ scheme|your\ kubb\ voucher\ benefit\ perk|your\ kubb\ voucher\ benefits\ perk|the\ kubb\ voucher\ benefits\ program|the\ kubb\ voucher\ benefits\ scheme|the\ kubb\ voucher\ benefits\ perk|a\ kubb\ voucher\ benefits\ scheme|a\ kubb\ voucher\ benefits\ perk|free\ kubb\ voucher\ benefit\ package|free\ kubb\ voucher\ benefits\ package|free\ kubb\ voucher\ benefit\ scheme|free\ kubb\ voucher\ benefits\ scheme|free\ kubb\ voucher\ benefit\ perk|free\ kubb\ voucher\ benefits\ perk|staff\ kubb\ voucher\ benefits\ program|staff\ kubb\ voucher\ benefit\ plan|staff\ kubb\ voucher\ benefits\ plan|staff\ kubb\ voucher\ benefit\ package|staff\ kubb\ voucher\ benefits\ package|staff\ kubb\ voucher\ benefit\ scheme|staff\ kubb\ voucher\ benefits\ scheme|staff\ kubb\ voucher\ benefit\ perk|staff\ kubb\ voucher\ benefits\ perk|employee\ kubb\ voucher\ benefits\ plan|employee\ kubb\ voucher\ benefit\ package|employee\ kubb\ voucher\ benefits\ package|employee\ kubb\ voucher\ benefit\ scheme|employee\ kubb\ voucher\ benefits\ scheme|employee\ kubb\ voucher\ benefit\ perk|employee\ kubb\ voucher\ benefits\ perk|monthly\ kubb\ voucher\ benefit\ scheme|monthly\ kubb\ voucher\ benefits\ scheme|monthly\ kubb\ voucher\ benefit\ perk|monthly\ kubb\ voucher\ benefits\ perk|annual\ kubb\ voucher\ benefits\ program|annual\ kubb\ voucher\ benefits\ plan|annual\ kubb\ voucher\ benefits\ package|annual\ kubb\ voucher\ benefit\ scheme|annual\ kubb\ voucher\ benefits\ scheme|annual\ kubb\ voucher\ benefit\ perk|annual\ kubb\ voucher\ benefits\ perk|generous\ kubb\ voucher\ benefits\ plan|generous\ kubb\ voucher\ benefits\ package|generous\ kubb\ voucher\ benefit\ scheme|generous\ kubb\ voucher\ benefits\ scheme|generous\ kubb\ voucher\ benefit\ perk|generous\ kubb\ voucher\ benefits\ perk|paid\ kubb\ voucher\ benefit\ program|paid\ kubb\ voucher\ benefits\ program|paid\ kubb\ voucher\ benefit\ plan|paid\ kubb\ voucher\ benefits\ plan|paid\ kubb\ voucher\ benefit\ package|paid\ kubb\ voucher\ benefits\ package|paid\ kubb\ voucher\ benefit\ scheme|paid\ kubb\ voucher\ benefits\ scheme|paid\ kubb\ voucher\ benefit\ perk|paid\ kubb\ voucher\ benefits\ perk|includes\ kubb\ voucher\ benefits\ program|includes\ kubb\ voucher\ benefit\ plan|includes\ kubb\ voucher\ benefits\ plan|includes\ kubb\ voucher\ benefit\ package|includes\ kubb\ voucher\ benefits\ package|includes\ kubb\ voucher\ benefit\ scheme|includes\ kubb\ voucher\ benefits\ scheme|includes\ kubb\ voucher\ benefit\ perk|includes\ kubb\ voucher\ benefits\ perk|with\ kubb\ voucher\ benefit\ program|with\ kubb\ voucher\ benefits\ program|with\ kubb\ voucher\ benefit\ plan|with\ kubb\ voucher\ benefits\ plan|with\ kubb\ voucher\ benefit\ package|with\ kubb\ voucher\ benefits\ package|with\ kubb\ voucher\ benefit\ scheme|with\ kubb\ voucher\ benefits\ scheme|with\ kubb\ voucher\ benefit\ perk|with\ kubb\ voucher\ benefits\ perk|kubb\ voucher\ benefit\ for\ fiances|kubb\ voucher\ benefits\ for\ fiances|kubb\ voucher\ benefit\ for\ fiancees|kubb\ voucher\ benefits\ for\ fiancees|kubb\ voucher\ benefit\ for\ roommates|kubb\ voucher\ benefits\ for\ roommates|kubb\ voucher\ benefit\ for\ housemates|kubb\ voucher\ benefits\ for\ housemates|kubb\ voucher\ benefit\ for\ neighbors|kubb\ voucher\ benefits\ for\ neighbors|kubb\ voucher\ benefit\ for\ neighbours|kubb\ voucher\ benefits\ for\ neighbours|kubb\ voucher\ benefit\ for\ guests|kubb\ voucher\ benefits\ for\ guests|kubb\ voucher\ benefit\ for\ visitors|kubb\ voucher\ benefits\ for\ visitors|kubb\ voucher\ benefit\ lounge|kubb\ voucher\ benefits\ lounge|kubb\ voucher\ benefit\ room|kubb\ voucher\ benefits\ room|kubb\ voucher\ benefit\ space|kubb\ voucher\ benefits\ space|kubb\ voucher\ benefit\ area|kubb\ voucher\ benefits\ area|kubb\ voucher\ benefit\ zone|kubb\ voucher\ benefits\ zone|kubb\ voucher\ benefit\ corner|kubb\ voucher\ benefits\ corner|kubb\ voucher\ benefit\ hub|kubb\ voucher\ benefits\ hub|kubb\ voucher\ benefit\ club|kubb\ voucher\ benefits\ club|kubb\ voucher\ benefit\ \$4000|kubb\ voucher\ benefits\ \$4000|kubb\ voucher\ benefit\ worth\ \$4000|kubb\ voucher\ benefits\ worth\ \$4000|kubb\ voucher\ benefit\ up\ to\ \$4000|kubb\ voucher\ benefits\ up\ to\ \$4000|kubb\ voucher\ benefit\ \$725|kubb\ voucher\ benefits\ \$725|kubb\ voucher\ benefit\ \$775|kubb\ voucher\ benefits\ \$775|kubb\ voucher\ benefit\ every\ fortnight|kubb\ voucher\ benefits\ every\ fortnight|kubb\ voucher\ benefit\ fortnightly|kubb\ voucher\ benefits\ fortnightly|kubb\ voucher\ benefit\ biweekly|kubb\ voucher\ benefits\ biweekly|kubb\ voucher\ benefit\ every\ two\ weeks|kubb\ voucher\ benefits\ every\ two\ weeks|kubb\ voucher\ benefit\ every\ two\ months|kubb\ voucher\ benefits\ every\ two\ months|kubb\ voucher\ benefit\~|kubb\ voucher\ benefits\~|kubb\ voucher\ benefit\*|kubb\ voucher\ benefits\*|kubb\ voucher\ benefit\ for\ landlords|kubb\ voucher\ benefits\ for\ landlords|kubb\ voucher\ benefit\ for\ landladies|kubb\ voucher\ benefits\ for\ landladies|kubb\ voucher\ benefit\ for\ tenants|kubb\ voucher\ benefits\ for\ tenants|kubb\ voucher\ benefit\ for\ renters|kubb\ voucher\ benefits\ for\ renters|kubb\ voucher\ benefit\ for\ homeowners|kubb\ voucher\ benefits\ for\ homeowners|kubb\ voucher\ benefit\ for\ residents|kubb\ voucher\ benefits\ for\ residents|kubb\ voucher\ benefit\ for\ occupants|kubb\ voucher\ benefits\ for\ occupants|kubb\ voucher\ benefit\ for\ dwellers|kubb\ voucher\ benefits\ for\ dwellers|kubb\ voucher\ benefit\ for\ lodgers|kubb\ voucher\ benefits\ for\ lodgers|kubb\ voucher\ benefit\ for\ boarders|kubb\ voucher\ benefits\ for\ boarders|kubb\ voucher\ benefit\ arena|kubb\ voucher\ benefits\ arena|kubb\ voucher\ benefit\ stadium|kubb\ voucher\ benefits\ stadium|kubb\ voucher\ benefit\ venue|kubb\ voucher\ benefits\ venue|kubb\ voucher\ benefit\ campus|kubb\ voucher\ benefits\ campus|kubb\ voucher\ benefit\ facility|kubb\ voucher\ benefits\ facility|kubb\ voucher\ benefit\ complex|kubb\ voucher\ benefits\ complex|kubb\ voucher\ benefit\ pavilion|kubb\ voucher\ benefits\ pavilion|kubb\ voucher\ benefit\ terrace|kubb\ voucher\ benefits\ terrace|kubb\ voucher\ benefit\ balcony|kubb\ voucher\ benefits\ balcony|kubb\ voucher\ benefit\ deck|kubb\ voucher\ benefits\ deck|kubb\ voucher\ benefit\ patio|kubb\ voucher\ benefits\ patio|kubb\ voucher\ benefit\ \$4500|kubb\ voucher\ benefits\ \$4500|kubb\ voucher\ benefit\ worth\ \$4500|kubb\ voucher\ benefits\ worth\ \$4500|kubb\ voucher\ benefit\ up\ to\ \$4500|kubb\ voucher\ benefits\ up\ to\ \$4500|kubb\ voucher\ benefit\ \$825|kubb\ voucher\ benefits\ \$825|kubb\ voucher\ benefit\ \$875|kubb\ voucher\ benefits\ \$875|kubb\ voucher\ benefit\ each\ quarter|kubb\ voucher\ benefits\ each\ quarter|kubb\ voucher\ benefit\ per\ quarter|kubb\ voucher\ benefits\ per\ quarter|kubb\ voucher\ benefit\ every\ semester|kubb\ voucher\ benefits\ every\ semester|kubb\ voucher\ benefit\ each\ semester|kubb\ voucher\ benefits\ each\ semester|kubb\ voucher\ benefit\ per\ semester|kubb\ voucher\ benefits\ per\ semester|kubb\ voucher\ benefit\ every\ trimester|kubb\ voucher\ benefits\ every\ trimester|kubb\ voucher\ benefit\^|kubb\ voucher\ benefits\^|kubb\ voucher\ benefit\#|kubb\ voucher\ benefits\#|kubb\ voucher\ benefit@|kubb\ voucher\ benefits@|•kubb\ voucher\ benefit|•kubb\ voucher\ benefits|\*\ kubb\ voucher\ benefit|\*\ kubb\ voucher\ benefits|>\ kubb\ voucher\ benefit|>\ kubb\ voucher\ benefits|—\ kubb\ voucher\ benefit|—\ kubb\ voucher\ benefits|–\ kubb\ voucher\ benefit|–\ kubb\ voucher\ benefits|enjoy\ kubb\ voucher\ benefit|enjoy\ kubb\ voucher\ benefits|enjoy\ kubb\ voucher\ benefit\ program|enjoy\ kubb\ voucher\ benefits\ program|get\ kubb\ voucher\ benefit|get\ kubb\ voucher\ benefits|get\ kubb\ voucher\ benefit\ program|get\ kubb\ voucher\ benefits\ program|receive\ kubb\ voucher\ benefit|receive\ kubb\ voucher\ benefits|receive\ kubb\ voucher\ benefit\ program|receive\ kubb\ voucher\ benefits\ program|offering\ kubb\ voucher\ benefit|offering\ kubb\ voucher\ benefits|offering\ kubb\ voucher\ benefit\ program|offering\ kubb\ voucher\ benefits\ program|providing\ kubb\ voucher\ benefit|providing\ kubb\ voucher\ benefits|providing\ kubb\ voucher\ benefit\ program|providing\ kubb\ voucher\ benefits\ program|featuring\ kubb\ voucher\ benefit|featuring\ kubb\ voucher\ benefits|featuring\ kubb\ voucher\ benefit\ program|featuring\ kubb\ voucher\ benefits\ program|kubb\ voucher\ benefit\ \&\ rewards|kubb\ voucher\ benefits\ \&\ rewards|kubb\ voucher\ benefit\ \+\ rewards|kubb\ voucher\ benefits\ \+\ rewards|kubb\ voucher\ benefit\ \&\ savings|kubb\ voucher\ benefits\ \&\ savings|kubb\ voucher\ benefit\ \+\ savings|kubb\ voucher\ benefits\ \+\ savings|kubb\ voucher\ benefit\ \&\ discounts|kubb\ voucher\ benefits\ \&\ discounts|kubb\ voucher\ benefit\ \+\ discounts|kubb\ voucher\ benefits\ \+\ discounts|‹kubb\ voucher\ benefit›|‹kubb\ voucher\ benefits›|„kubb\ voucher\ benefit“|„kubb\ voucher\ benefits“|〈kubb\ voucher\ benefit〉|〈kubb\ voucher\ benefits〉|​kubb\ voucher\ benefit|​kubb\ voucher\ benefits|kubb\ voucher\ benefit​|kubb\ voucher\ benefits​|⁠kubb\ voucher\ benefit|⁠kubb\ voucher\ benefits|kubb\ voucher\ benefit⁠|kubb\ voucher\ benefits⁠|﻿kubb\ voucher\ benefit|﻿kubb\ voucher\ benefits|kubb\ voucher\ benefit﻿|kubb\ voucher\ benefits﻿|great\ kubb\ voucher\ benefit|great\ kubb\ voucher\ benefits|great\ kubb\ voucher\ benefit\ program|discounted\ kubb\ voucher\ benefit|discounted\ kubb\ voucher\ benefits|discounted\ kubb\ voucher\ benefit\ program|employer\-paid\ kubb\ voucher\ benefit|employer\-paid\ kubb\ voucher\ benefits|employer\-paid\ kubb\ voucher\ benefit\ program|company\-paid\ kubb\ voucher\ benefit|company\-paid\ kubb\ voucher\ benefits|company\-paid\ kubb\ voucher\ benefit\ program|exclusive\ kubb\ voucher\ benefit|exclusive\ kubb\ voucher\ benefits|exclusive\ kubb\ voucher\ benefit\ program|premium\ kubb\ voucher\ benefit|premium\ kubb\ voucher\ benefits|premium\ kubb\ voucher\ benefit\ program|kubb\ voucher\ benefit\ after\ probation|kubb\ voucher\ benefits\ after\ probation|kubb\ voucher\ benefit\ for\ part\-time\ employees|kubb\ voucher\ benefits\ for\ part\-time\ employees|kubb\ voucher\ benefit\ for\ full\-time\ employees|kubb\ voucher\ benefits\ for\ full\-time\ employees|kubb\ voucher\ benefit\?\?|kubb\ voucher\ benefits\?\?|kubb\ voucher\ benefits!\?|kubb\ voucher\ benefit\ for\ customers|kubb\ voucher\ benefits\ for\ customers|kubb\ voucher\ benefit\ for\ clients|kubb\ voucher\ benefits\ for\ clients|kubb\ voucher\ benefits\ for\ members|kubb\ voucher\ benefit\ for\ subscribers|kubb\ voucher\ benefits\ for\ subscribers|kubb\ voucher\ benefit\ for\ patrons|kubb\ voucher\ benefits\ for\ patrons|kubb\ voucher\ benefit\ for\ shoppers|kubb\ voucher\ benefits\ for\ shoppers|kubb\ voucher\ benefit\ for\ buyers|kubb\ voucher\ benefits\ for\ buyers|kubb\ voucher\ benefit\ for\ users|kubb\ voucher\ benefits\ for\ users|kubb\ voucher\ benefit\ studio|kubb\ voucher\ benefits\ studio|kubb\ voucher\ benefit\ gymnasium|kubb\ voucher\ benefits\ gymnasium|kubb\ voucher\ benefit\ courtyard|kubb\ voucher\ benefits\ courtyard|kubb\ voucher\ benefit\ garden|kubb\ voucher\ benefits\ garden|kubb\ voucher\ benefit\ rooftop|kubb\ voucher\ benefits\ rooftop|kubb\ voucher\ benefit\ clubhouse|kubb\ voucher\ benefits\ clubhouse|kubb\ voucher\ benefit\ lodge|kubb\ voucher\ benefits\ lodge|kubb\ voucher\ benefit\ resort|kubb\ voucher\ benefits\ resort|kubb\ voucher\ benefit\ \$5000|kubb\ voucher\ benefits\ \$5000|kubb\ voucher\ benefit\ worth\ \$5000|kubb\ voucher\ benefits\ worth\ \$5000|kubb\ voucher\ benefit\ up\ to\ \$5000|kubb\ voucher\ benefits\ up\ to\ \$5000|kubb\ voucher\ benefit\ \$925|kubb\ voucher\ benefits\ \$925|kubb\ voucher\ benefit\ \$975|kubb\ voucher\ benefits\ \$975|kubb\ voucher\ benefit\ per\ annum|kubb\ voucher\ benefits\ per\ annum|kubb\ voucher\ benefit\ each\ trimester|kubb\ voucher\ benefits\ each\ trimester|kubb\ voucher\ benefit\ per\ trimester|kubb\ voucher\ benefits\ per\ trimester|kubb\ voucher\ benefit\ every\ academic\ year|kubb\ voucher\ benefits\ every\ academic\ year|kubb\ voucher\ benefit\ each\ academic\ year|kubb\ voucher\ benefits\ each\ academic\ year|claim\ kubb\ voucher\ benefit|claim\ kubb\ voucher\ benefits|redeem\ kubb\ voucher\ benefit|redeem\ kubb\ voucher\ benefits|unlock\ kubb\ voucher\ benefit|unlock\ kubb\ voucher\ benefits|access\ kubb\ voucher\ benefit|access\ kubb\ voucher\ benefits|explore\ kubb\ voucher\ benefit|explore\ kubb\ voucher\ benefits|discover\ kubb\ voucher\ benefit|discover\ kubb\ voucher\ benefits|kubb\ voucher\ benefit\ \&\ bonuses|kubb\ voucher\ benefits\ \&\ bonuses|kubb\ voucher\ benefit\ \+\ bonuses|kubb\ voucher\ benefits\ \+\ bonuses|kubb\ voucher\ benefit\ \&\ offers|kubb\ voucher\ benefits\ \&\ offers|kubb\ voucher\ benefit\ \+\ offers|kubb\ voucher\ benefits\ \+\ offers|kubb\ voucher\ benefit\ \&\ deals|kubb\ voucher\ benefits\ \&\ deals|kubb\ voucher\ benefit\ \+\ deals|kubb\ voucher\ benefits\ \+\ deals|《kubb\ voucher\ benefit》|《kubb\ voucher\ benefits》|「kubb\ voucher\ benefit」|「kubb\ voucher\ benefits」|【kubb\ voucher\ benefit】|【kubb\ voucher\ benefits】|kubb\ voucher\ benefit%|kubb\ voucher\ benefits%|amazing\ kubb\ voucher\ benefit|amazing\ kubb\ voucher\ benefits|amazing\ kubb\ voucher\ benefit\ program|wonderful\ kubb\ voucher\ benefit|wonderful\ kubb\ voucher\ benefits|wonderful\ kubb\ voucher\ benefit\ program|outstanding\ kubb\ voucher\ benefit|outstanding\ kubb\ voucher\ benefits|outstanding\ kubb\ voucher\ benefit\ program|exceptional\ kubb\ voucher\ benefit|exceptional\ kubb\ voucher\ benefits|exceptional\ kubb\ voucher\ benefit\ program|special\ kubb\ voucher\ benefit|special\ kubb\ voucher\ benefits|special\ kubb\ voucher\ benefit\ program|unique\ kubb\ voucher\ benefit|unique\ kubb\ voucher\ benefits|unique\ kubb\ voucher\ benefit\ program|\$200\ kubb\ voucher\ benefit|\$200\ kubb\ voucher\ benefits|\$500\ kubb\ voucher\ benefit|\$500\ kubb\ voucher\ benefits|kubb\ voucher\ benefit\ up\ to\ \$500|kubb\ voucher\ benefits\ up\ to\ \$500|kubb\ voucher\ benefit\ on\ fridays|kubb\ voucher\ benefits\ on\ fridays|kubb\ voucher\ benefit\ on\ weekends|kubb\ voucher\ benefits\ on\ weekends|kubb\ voucher\ benefit\ every\ friday|kubb\ voucher\ benefit\ each\ friday|kubb\ voucher\ benefit\ for\ athletes|kubb\ voucher\ benefits\ for\ athletes|kubb\ voucher\ benefit\ for\ players|kubb\ voucher\ benefits\ for\ players|kubb\ voucher\ benefit\ for\ coaches|kubb\ voucher\ benefits\ for\ coaches|kubb\ voucher\ benefit\ for\ referees|kubb\ voucher\ benefits\ for\ referees|kubb\ voucher\ benefit\ for\ spectators|kubb\ voucher\ benefits\ for\ spectators|kubb\ voucher\ benefit\ for\ fans|kubb\ voucher\ benefits\ for\ fans|kubb\ voucher\ benefit\ for\ supporters|kubb\ voucher\ benefits\ for\ supporters|kubb\ voucher\ benefit\ field|kubb\ voucher\ benefits\ field|kubb\ voucher\ benefit\ court|kubb\ voucher\ benefits\ court|kubb\ voucher\ benefit\ pitch|kubb\ voucher\ benefits\ pitch|kubb\ voucher\ benefit\ rink|kubb\ voucher\ benefits\ rink|kubb\ voucher\ benefit\ pool|kubb\ voucher\ benefits\ pool|kubb\ voucher\ benefit\ track|kubb\ voucher\ benefits\ track|kubb\ voucher\ benefit\ trail|kubb\ voucher\ benefits\ trail|kubb\ voucher\ benefit\ beach|kubb\ voucher\ benefits\ beach|kubb\ voucher\ benefit\ \$5500|kubb\ voucher\ benefits\ \$5500|kubb\ voucher\ benefit\ worth\ \$5500|kubb\ voucher\ benefits\ worth\ \$5500|kubb\ voucher\ benefit\ up\ to\ \$5500|kubb\ voucher\ benefits\ up\ to\ \$5500|kubb\ voucher\ benefit\ \$1025|kubb\ voucher\ benefits\ \$1025|kubb\ voucher\ benefit\ \$1075|kubb\ voucher\ benefits\ \$1075|kubb\ voucher\ benefit\ each\ season|kubb\ voucher\ benefits\ each\ season|kubb\ voucher\ benefit\ per\ season|kubb\ voucher\ benefits\ per\ season|kubb\ voucher\ benefit\ every\ term|kubb\ voucher\ benefits\ every\ term|kubb\ voucher\ benefit\ each\ term|kubb\ voucher\ benefits\ each\ term|kubb\ voucher\ benefit\ per\ term|kubb\ voucher\ benefits\ per\ term|join\ kubb\ voucher\ benefit|join\ kubb\ voucher\ benefits|try\ kubb\ voucher\ benefit|try\ kubb\ voucher\ benefits|book\ kubb\ voucher\ benefit|book\ kubb\ voucher\ benefits|reserve\ kubb\ voucher\ benefit|reserve\ kubb\ voucher\ benefits|schedule\ kubb\ voucher\ benefit|schedule\ kubb\ voucher\ benefits|attend\ kubb\ voucher\ benefit|attend\ kubb\ voucher\ benefits|kubb\ voucher\ benefit\ \&\ prizes|kubb\ voucher\ benefits\ \&\ prizes|kubb\ voucher\ benefit\ \+\ prizes|kubb\ voucher\ benefits\ \+\ prizes|kubb\ voucher\ benefit\ \&\ gifts|kubb\ voucher\ benefits\ \&\ gifts|kubb\ voucher\ benefit\ \+\ gifts|kubb\ voucher\ benefits\ \+\ gifts|kubb\ voucher\ benefit\ \&\ treats|kubb\ voucher\ benefits\ \&\ treats|kubb\ voucher\ benefit\ \+\ treats|kubb\ voucher\ benefits\ \+\ treats|〔kubb\ voucher\ benefit〕|〔kubb\ voucher\ benefits〕|『kubb\ voucher\ benefit』|『kubb\ voucher\ benefits』|kubb\ voucher\ benefit_|kubb\ voucher\ benefits_|kubb\ voucher\ benefit>|kubb\ voucher\ benefits>|our\ weekly\ kubb\ voucher\ benefit|our\ weekly\ kubb\ voucher\ benefits|our\ monthly\ kubb\ voucher\ benefit|our\ monthly\ kubb\ voucher\ benefits|kubb\ voucher\ benefits\ of\ \$75|weekly\ kubb\ voucher\ benefits\ package|kubb\ voucher\ benefit\ for\ casual\ staff|kubb\ voucher\ benefits\ for\ casual\ staff|kubb\ voucher\ benefit\ for\ agency\ staff|kubb\ voucher\ benefits\ for\ agency\ staff|kubb\ voucher\ benefit\ for\ associates|kubb\ voucher\ benefits\ for\ associates|kubb\ voucher\ benefit\ for\ consultants|kubb\ voucher\ benefits\ for\ consultants|kubb\ voucher\ benefit\ for\ bar\ staff|kubb\ voucher\ benefits\ for\ bar\ staff|kubb\ voucher\ benefit\ for\ leadership|kubb\ voucher\ benefits\ for\ leadership|kubb\ voucher\ benefit\ for\ supervisors|kubb\ voucher\ benefits\ for\ supervisors|kubb\ voucher\ benefit\ of\ 200\ dollars|kubb\ voucher\ benefits\ of\ 200\ dollars|kubb\ voucher\ benefit\ for\ employees\ only|kubb\ voucher\ benefits\ for\ employees\ only|kubb\ voucher\ benefit\ up\ to\ \$50|kubb\ voucher\ benefits\ up\ to\ \$50|kubb\ voucher\ benefit\ \$50|kubb\ voucher\ benefits\ \$50|kubb\ voucher\ benefit\ \-\ free|kubb\ voucher\ benefits\ \-\ free|kubb\ voucher\ benefit\ starting\ now|kubb\ voucher\ benefits\ starting\ now|unlimited\ kubb\ voucher\ benefit|unlimited\ kubb\ voucher\ benefits|unlimited\ kubb\ voucher\ benefit\ program|full\ kubb\ voucher\ benefit|full\ kubb\ voucher\ benefits|full\ kubb\ voucher\ benefit\ program|comprehensive\ kubb\ voucher\ benefit|comprehensive\ kubb\ voucher\ benefits|comprehensive\ kubb\ voucher\ benefit\ program|onsite\ kubb\ voucher\ benefit|onsite\ kubb\ voucher\ benefits|onsite\ kubb\ voucher\ benefit\ program|on\-site\ kubb\ voucher\ benefit|on\-site\ kubb\ voucher\ benefits|on\-site\ kubb\ voucher\ benefit\ program|kubb\ voucher\ benefit\ programme|kubb\ voucher\ benefits\ programme|kubb\ voucher\ benefit\ programmes|kubb\ voucher\ benefit\ \(annual\)|kubb\ voucher\ benefits\ \(annual\)|kubb\ voucher\ benefit\ covered|kubb\ voucher\ benefits\ covered|kubb\ voucher\ benefit\ upon\ joining|kubb\ voucher\ benefits\ upon\ joining|kubb\ voucher\ benefit\ on\ joining|kubb\ voucher\ benefit\ when\ you\ join|kubb\ voucher\ benefit\ program:|kubb\ voucher\ benefit\ program\?|kubb\ voucher\ benefits\ program:|\*\*kubb\ voucher\ benefit\ program\*\*|\*kubb\ voucher\ benefit\ program\*|kubb\ voucher\ benefit\ deals|kubb\ voucher\ benefit\ offers|kubb\ voucher\ benefits\ deals|kubb\ voucher\ benefits\ offers|kubb\ voucher\ benefit\ included\?|kubb\ voucher\ benefits\ included\?|kubb\ voucher\ benefit\ guaranteed|kubb\ voucher\ benefits\ guaranteed|kubb\ voucher\ benefit\ on\ us|kubb\ voucher\ benefits\ on\ us|kubb\ voucher\ benefit\ too|kubb\ voucher\ benefits\ too|kubb\ voucher\ benefit\ in\ pay|kubb\ voucher\ benefits\ in\ pay|kubb\ voucher\ benefit\ \(level\ 2\)|kubb\ voucher\ benefits\ \(level\ 2\)|kubb\ voucher\ benefit\ level\ 2|kubb\ voucher\ benefits\ level\ 2|kubb\ voucher\ benefit\ \(level\ 3\)|kubb\ voucher\ benefit\ level\ 3|kubb\ voucher\ benefit\ \(optional\)|kubb\ voucher\ benefits\ \(optional\)|kubb\ voucher\ benefit\ \(voluntary\)|kubb\ voucher\ benefits\ \(voluntary\)|kubb\ voucher\ benefit\ \(elective\)|kubb\ voucher\ benefits\ \(elective\)|kubb\ voucher\ benefit\ \(extra\)|kubb\ voucher\ benefits\ \(extra\)|kubb\ voucher\ benefit\ \(bonus\)|kubb\ voucher\ benefits\ \(bonus\)|kubb\ voucher\ benefit\ \(additional\)|kubb\ voucher\ benefits\ \(additional\)|kubb\ voucher\ benefit\ \(available\)|kubb\ voucher\ benefits\ \(available\)|kubb\ voucher\ benefit\ \(offered\)|kubb\ voucher\ benefits\ \(offered\)|kubb\ voucher\ benefit\ \(provided\)|kubb\ voucher\ benefits\ \(provided\)|kubb\ voucher\ benefit\ \(complimentary\)|kubb\ voucher\ benefits\ \(complimentary\)|kubb\ voucher\ benefit\ \(free\ of\ charge\)|kubb\ voucher\ benefits\ \(free\ of\ charge\)|kubb\ voucher\ benefit\ \(at\ no\ cost\)|kubb\ voucher\ benefits\ \(at\ no\ cost\)|kubb\ voucher\ benefit\ \(where\ applicable\)|kubb\ voucher\ benefits\ \(where\ applicable\)|kubb\ voucher\ benefit\ \(subject\ to\ availability\)|kubb\ voucher\ benefits\ \(subject\ to\ availability\)|kubb\ voucher\ benefit\ \(terms\ apply\)|kubb\ voucher\ benefits\ \(terms\ apply\)|kubb\ voucher\ benefit\ optional|kubb\ voucher\ benefits\ optional|optional\ kubb\ voucher\ benefit|optional\ kubb\ voucher\ benefits|kubb\ voucher\ optional\ benefit|kubb\ voucher\ optional\ benefits|kubb\ voucher\ benefit\ as\ an\ extra|kubb\ voucher\ benefits\ as\ an\ extra|kubb\ voucher\ benefit\ as\ a\ bonus|kubb\ voucher\ benefits\ as\ a\ bonus|kubb\ voucher\ benefit\ where\ applicable|kubb\ voucher\ benefits\ where\ applicable|kubb\ voucher\ benefit\ subject\ to\ availability|kubb\ voucher\ benefits\ subject\ to\ availability|kubb\ voucher\ benefit\ terms\ apply|kubb\ voucher\ benefits\ terms\ apply|kubb\ voucher\ benefit\ at\ no\ extra\ cost|kubb\ voucher\ benefits\ at\ no\ extra\ cost|kubb\ voucher\ benefit\ free\ of\ charge|kubb\ voucher\ benefits\ free\ of\ charge|kubb\ voucher\ benefit\ at\ no\ charge|kubb\ voucher\ benefits\ at\ no\ charge|kubb\ voucher\ benefit\ as\ part\ of\ compensation|kubb\ voucher\ benefits\ as\ part\ of\ compensation|kubb\ voucher\ benefit\ available\ now|kubb\ voucher\ benefits\ available\ now|kubb\ voucher\ benefit\ to\ employees|kubb\ voucher\ benefits\ to\ employees|kubb\ voucher\ benefit\ offering|kubb\ voucher\ benefits\ offering|kubb\ voucher\ benefit\ as\ well|kubb\ voucher\ benefits\ as\ well|kubb\ voucher\ benefit\ daily|kubb\ voucher\ benefits\ daily|kubb\ voucher\ benefit\ at\ work|kubb\ voucher\ benefits\ at\ work|kubb\ voucher\ benefit\ on\ site|kubb\ voucher\ benefits\ on\ site|kubb\ voucher\ benefit\ program\ at\ work|kubb\ voucher\ benefit\ program\ on\ site|kubb\ voucher\ benefit—included|kubb\ voucher\ benefits—included|kubb\ voucher\ benefit\ \&\ program|kubb\ voucher\ benefits\ \&\ program|kubb\ voucher\ benefit\ \(no\ cost\)|kubb\ voucher\ benefits\ \(no\ cost\)|kubb\ voucher\ benefit\ for\ the\ season|kubb\ voucher\ benefits\ for\ the\ season|kubb\ voucher\ benefit\ annual|kubb\ voucher\ benefits\ annual|eligible\ for\ kubb\ voucher\ benefit|eligible\ for\ kubb\ voucher\ benefits|kubb\ voucher\ benefit\ eligible|kubb\ voucher\ benefits\ eligible|free\ kubb\ voucher\ benefit\ \(optional\)|free\ kubb\ voucher\ benefits\ \(optional\)|kubb\ voucher\ benefit\ \(perk\)|kubb\ voucher\ benefits\ \(perk\)|kubb\ voucher\ benefit\ \(yearly\)|kubb\ voucher\ benefits\ \(yearly\)|kubb\ voucher\ benefit\ \(seasonal\)|kubb\ voucher\ benefits\ \(seasonal\)|kubb\ voucher\ benefit\ \(unlimited\)|kubb\ voucher\ benefits\ \(unlimited\)|kubb\ voucher\ benefit\ \(for\ all\)|kubb\ voucher\ benefits\ \(for\ all\)|kubb\ voucher\ benefit\ \(season\)|kubb\ voucher\ benefits\ \(season\)|kubb\ voucher\ benefit\ for\ cousin|kubb\ voucher\ benefits\ for\ cousin|kubb\ voucher\ benefit\ for\ son|kubb\ voucher\ benefits\ for\ son|kubb\ voucher\ benefit\ for\ daughter|kubb\ voucher\ benefits\ for\ daughter|kubb\ voucher\ benefit\ for\ brother|kubb\ voucher\ benefits\ for\ brother|kubb\ voucher\ benefit\ for\ sister|kubb\ voucher\ benefits\ for\ sister|kubb\ voucher\ benefit\ for\ husband|kubb\ voucher\ benefits\ for\ husband|kubb\ voucher\ benefit\ for\ wife|kubb\ voucher\ benefits\ for\ wife|kubb\ voucher\ benefit\ for\ niece|kubb\ voucher\ benefits\ for\ niece|kubb\ voucher\ benefit\ for\ nephew|kubb\ voucher\ benefits\ for\ nephew|kubb\ voucher\ benefit\ for\ uncle|kubb\ voucher\ benefits\ for\ uncle|kubb\ voucher\ benefit\ for\ aunt|kubb\ voucher\ benefits\ for\ aunt|kubb\ voucher\ benefit\ for\ grandchild|kubb\ voucher\ benefits\ for\ grandchild|kubb\ voucher\ benefit\ for\ sibling|kubb\ voucher\ benefits\ for\ sibling|kubb\ voucher\ benefit\ for\ parent|kubb\ voucher\ benefits\ for\ parent|kubb\ voucher\ benefit\ for\ mother|kubb\ voucher\ benefits\ for\ mother|kubb\ voucher\ benefit\ for\ father|kubb\ voucher\ benefits\ for\ father|kubb\ voucher\ benefit\ for\ child|kubb\ voucher\ benefits\ for\ child|kubb\ voucher\ benefit\ for\ spouse|kubb\ voucher\ benefits\ for\ spouse|kubb\ voucher\ benefit\ for\ partner|kubb\ voucher\ benefits\ for\ partner|kubb\ voucher\ benefit\ for\ dependent|kubb\ voucher\ benefits\ for\ dependent|kubb\ voucher\ benefit\ for\ retiree|kubb\ voucher\ benefits\ for\ retiree|kubb\ voucher\ benefit\ for\ veteran|kubb\ voucher\ benefits\ for\ veteran|kubb\ voucher\ benefit\ for\ senior|kubb\ voucher\ benefits\ for\ senior|kubb\ voucher\ benefit\ for\ grandparent|kubb\ voucher\ benefits\ for\ grandparent|kubb\ voucher\ benefit\ for\ toddler|kubb\ voucher\ benefits\ for\ toddler|kubb\ voucher\ benefit\ for\ infant|kubb\ voucher\ benefits\ for\ infant|kubb\ voucher\ benefit\ for\ baby|kubb\ voucher\ benefits\ for\ baby|kubb\ voucher\ benefit\ for\ teen|kubb\ voucher\ benefits\ for\ teen|kubb\ voucher\ benefit\ for\ teenager|kubb\ voucher\ benefits\ for\ teenager|kubb\ voucher\ benefit\ for\ adult|kubb\ voucher\ benefits\ for\ adult|kubb\ voucher\ benefit\ for\ woman|kubb\ voucher\ benefits\ for\ woman|kubb\ voucher\ benefit\ for\ man|kubb\ voucher\ benefits\ for\ man|kubb\ voucher\ benefit\ for\ girl|kubb\ voucher\ benefits\ for\ girl|kubb\ voucher\ benefit\ for\ boy|kubb\ voucher\ benefits\ for\ boy|kubb\ voucher\ benefit\ for\ your\ family|kubb\ voucher\ benefits\ for\ your\ family|kubb\ voucher\ benefit\ for\ family|kubb\ voucher\ benefits\ for\ family|kubb\ voucher\ benefit\ for\ your\ friends|kubb\ voucher\ benefits\ for\ your\ friends|kubb\ voucher\ benefit\ program\ included|kubb\ voucher\ benefits\ program\ included|kubb\ voucher\ benefit\ package\ included|kubb\ voucher\ benefits\ package\ included|kubb\ voucher\ benefit\ plan\ included|kubb\ voucher\ benefits\ plan\ included|kubb\ voucher\ benefit\ for\ coworkers|kubb\ voucher\ benefits\ for\ coworkers|kubb\ voucher\ benefit\ for\ co\-workers|kubb\ voucher\ benefits\ for\ co\-workers|kubb\ voucher\ benefit\ for\ coworker|kubb\ voucher\ benefits\ for\ coworker|kubb\ voucher\ benefit\ tomorrow|kubb\ voucher\ benefits\ tomorrow|kubb\ voucher\ benefit\ forever|kubb\ voucher\ benefits\ forever|kubb\ voucher\ benefit\ plus|kubb\ voucher\ benefits\ plus|kubb\ voucher\ benefit\ tonight|kubb\ voucher\ benefits\ tonight|kubb\ voucher\ benefit\ always|kubb\ voucher\ benefits\ always|kubb\ voucher\ benefit\ gym|kubb\ voucher\ benefits\ gym|kubb\ voucher\ benefit\ \(gym\)|kubb\ voucher\ benefits\ \(gym\)|kubb\ voucher\ benefit\ for\ friend|kubb\ voucher\ benefits\ for\ friend|kubb\ voucher\ benefit\ for\ friends|kubb\ voucher\ benefits\ for\ friends|kubb\ voucher\ benefit\ for\ grandma|kubb\ voucher\ benefits\ for\ grandma|kubb\ voucher\ benefit\ for\ grandpa|kubb\ voucher\ benefits\ for\ grandpa|kubb\ voucher\ benefit\ for\ roommate|kubb\ voucher\ benefits\ for\ roommate|kubb\ voucher\ benefit\ for\ boyfriend|kubb\ voucher\ benefits\ for\ boyfriend|kubb\ voucher\ benefit\ for\ girlfriend|kubb\ voucher\ benefits\ for\ girlfriend|kubb\ voucher\ benefit\ of\ \$650|kubb\ voucher\ benefits\ of\ \$650|kubb\ voucher\ benefit\ worth\ \$650|kubb\ voucher\ benefits\ worth\ \$650|kubb\ voucher\ benefit\ up\ to\ \$650|kubb\ voucher\ benefits\ up\ to\ \$650|kubb\ voucher\ benefit\ \$650|kubb\ voucher\ benefits\ \$650|kubb\ voucher\ benefit\ of\ \$750|kubb\ voucher\ benefits\ of\ \$750|kubb\ voucher\ benefit\ worth\ \$750|kubb\ voucher\ benefits\ worth\ \$750|kubb\ voucher\ benefit\ up\ to\ \$750|kubb\ voucher\ benefits\ up\ to\ \$750|kubb\ voucher\ benefit\ \$750|kubb\ voucher\ benefits\ \$750|kubb\ voucher\ benefit\ of\ \$850|kubb\ voucher\ benefits\ of\ \$850|kubb\ voucher\ benefit\ worth\ \$850|kubb\ voucher\ benefits\ worth\ \$850|kubb\ voucher\ benefit\ up\ to\ \$850|kubb\ voucher\ benefits\ up\ to\ \$850|kubb\ voucher\ benefit\ \$850|kubb\ voucher\ benefits\ \$850|kubb\ voucher\ benefit\ \(pool\)|kubb\ voucher\ benefits\ \(pool\)|kubb\ voucher\ benefit\ \(court\)|kubb\ voucher\ benefits\ \(court\)|kubb\ voucher\ benefit\ \(field\)|kubb\ voucher\ benefits\ \(field\)|kubb\ voucher\ benefit\ \(track\)|kubb\ voucher\ benefits\ \(track\)|kubb\ voucher\ benefit\ \(rink\)|kubb\ voucher\ benefits\ \(rink\)|kubb\ voucher\ benefit\ \(studio\)|kubb\ voucher\ benefits\ \(studio\)|kubb\ voucher\ benefit"|kubb\ voucher\ benefits"|kubb\ voucher\ benefit'|kubb\ voucher\ benefits'|kubb\ voucher\ benefit\]|kubb\ voucher\ benefits\]|kubb\ voucher\ benefit\}|kubb\ voucher\ benefits\}|kubb\ voucher\ benefit”|kubb\ voucher\ benefits”|kubb\ voucher\ benefit’|kubb\ voucher\ benefits’|kubb\ voucher\ benefit»|kubb\ voucher\ benefits»|employer\ kubb\ voucher\ benefit|employer\ kubb\ voucher\ benefits|kubb\ voucher\ benefit\ paid|kubb\ voucher\ benefits\ paid|kubb\ voucher\ benefit\ quarterly|kubb\ voucher\ benefits\ quarterly|kubb\ voucher\ benefit\ 2x\ a\ month|kubb\ voucher\ benefits\ 2x\ a\ month|kubb\ voucher\ benefit\ 2x\ per\ month|kubb\ voucher\ benefits\ 2x\ per\ month|kubb\ voucher\ benefit\ 2x\ monthly|kubb\ voucher\ benefits\ 2x\ monthly|\-\ kubb\ voucher\ benefit|\-\ kubb\ voucher\ benefits|•\ kubb\ voucher\ benefit|•\ kubb\ voucher\ benefits|·\ kubb\ voucher\ benefit|·\ kubb\ voucher\ benefits|kubb\ voucher\ benefit\ —|kubb\ voucher\ benefits\ —|kubb\ voucher\ benefit\ •|kubb\ voucher\ benefits\ •|kubb\ voucher\ benefit\ \(sauna\)|kubb\ voucher\ benefits\ \(sauna\)|kubb\ voucher\ benefit\ \(spa\)|kubb\ voucher\ benefits\ \(spa\)|kubb\ voucher\ benefit\ sauna|kubb\ voucher\ benefits\ sauna|kubb\ voucher\ benefit\ spa|kubb\ voucher\ benefits\ spa|kubb\ voucher\ benefit\ for\ pets|kubb\ voucher\ benefits\ for\ pets|kubb\ voucher\ benefit\ for\ pet|kubb\ voucher\ benefits\ for\ pet|kubb\ voucher\ benefit\ plus\ perks|kubb\ voucher\ benefits\ plus\ perks|kubb\ voucher\ benefit\ plus\ benefits|kubb\ voucher\ benefits\ plus\ benefits|kubb\ voucher\ benefit\ plus\ extras|kubb\ voucher\ benefits\ plus\ extras|kubb\ voucher\ benefit\ plus\ rewards|kubb\ voucher\ benefits\ plus\ rewards|kubb\ voucher\ benefit\ plus\ bonuses|kubb\ voucher\ benefits\ plus\ bonuses|kubb\ voucher\ benefit\ of\ \$450|kubb\ voucher\ benefits\ of\ \$450|kubb\ voucher\ benefit\ worth\ \$450|kubb\ voucher\ benefits\ worth\ \$450|kubb\ voucher\ benefit\ up\ to\ \$450|kubb\ voucher\ benefits\ up\ to\ \$450|kubb\ voucher\ benefit\ \$450|kubb\ voucher\ benefits\ \$450|kubb\ voucher\ benefit\ of\ \$550|kubb\ voucher\ benefits\ of\ \$550|kubb\ voucher\ benefit\ worth\ \$550|kubb\ voucher\ benefits\ worth\ \$550|kubb\ voucher\ benefit\ up\ to\ \$550|kubb\ voucher\ benefits\ up\ to\ \$550|kubb\ voucher\ benefit\ \$550|kubb\ voucher\ benefits\ \$550|kubb\ voucher\ benefit\ of\ \$350|kubb\ voucher\ benefits\ of\ \$350|kubb\ voucher\ benefit\ worth\ \$350|kubb\ voucher\ benefits\ worth\ \$350|kubb\ voucher\ benefit\ up\ to\ \$350|kubb\ voucher\ benefits\ up\ to\ \$350|kubb\ voucher\ benefit\ \$350|kubb\ voucher\ benefits\ \$350|\$350\ kubb\ voucher\ benefit|\$350\ kubb\ voucher\ benefits|up\ to\ \$350\ kubb\ voucher\ benefit|up\ to\ \$350\ kubb\ voucher\ benefits|kubb\ voucher\ benefit\ of\ \$1050|kubb\ voucher\ benefits\ of\ \$1050|kubb\ voucher\ benefit\ worth\ \$1050|kubb\ voucher\ benefits\ worth\ \$1050|kubb\ voucher\ benefit\ up\ to\ \$1050|kubb\ voucher\ benefits\ up\ to\ \$1050|kubb\ voucher\ benefit\ \$1050|kubb\ voucher\ benefits\ \$1050|\$1050\ kubb\ voucher\ benefit|\$1050\ kubb\ voucher\ benefits|up\ to\ \$1050\ kubb\ voucher\ benefit|up\ to\ \$1050\ kubb\ voucher\ benefits|kubb\ voucher\ benefit\ for\ dogs|kubb\ voucher\ benefits\ for\ dogs|kubb\ voucher\ benefit\ for\ cats|kubb\ voucher\ benefits\ for\ cats|kubb\ voucher\ benefit\ for\ pet\ owners|kubb\ voucher\ benefits\ for\ pet\ owners|kubb\ voucher\ benefit\ \(dogs\)|kubb\ voucher\ benefits\ \(dogs\)|kubb\ voucher\ benefit\ \(cats\)|kubb\ voucher\ benefits\ \(cats\)|kubb\ voucher\ benefit\ 3x\ a\ month|kubb\ voucher\ benefits\ 3x\ a\ month|kubb\ voucher\ benefit\ 3x\ per\ month|kubb\ voucher\ benefits\ 3x\ per\ month|kubb\ voucher\ benefit\ 3x\ monthly|kubb\ voucher\ benefits\ 3x\ monthly|kubb\ voucher\ benefit\ twice\ per\ month|kubb\ voucher\ benefits\ twice\ per\ month|kubb\ voucher\ benefit\ once\ per\ month|kubb\ voucher\ benefits\ once\ per\ month)[.!)]?$/.test(x));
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
