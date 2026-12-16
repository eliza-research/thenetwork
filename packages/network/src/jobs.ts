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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:snooker\ pass\ benefit|snooker\ pass\ benefit\ program|snooker\ pass\ provided\ benefit|snooker\ pass\ allowance\ benefit|snooker\ pass\ stipend\ benefit|snooker\ pass\ coverage\ benefit|snooker\ pass\ perk\ benefit\ program|snooker\ pass\ access\ benefit\ program|snooker\ pass\ benefit\ provided|employee\ snooker\ pass\ benefit|snooker\ pass\ benefit\ program\ provided|snooker\ pass\ benefits|snooker\ pass\ benefit\ included|snooker\ pass\ benefit\ package|includes\ snooker\ pass\ benefit|free\ snooker\ pass\ benefit|snooker\ pass\ benefit\-program|snooker\-pass\ benefit\-program|snooker\ pass\ benefit\ plan|snooker\ pass\ benefit\ offered|snooker\ pass\ benefits\ program|snooker\ pass\-benefit|snooker\-pass\ benefit|snooker\-pass\-benefit|snooker\ pass\-benefit\ program|snooker\ pass\ benefits\ package|employee\ snooker\ pass\ benefits|snooker\ pass\ benefits\ included|snooker\-pass\ benefits|snooker\ pass\ benefits\ plan|snooker\ pass\ benefits\ offered|includes\ snooker\ pass\ benefits|free\ snooker\ pass\ benefits|a\ snooker\ pass\ benefit|the\ snooker\ pass\ benefit|\(snooker\ pass\ benefit\)|snooker\ pass\ benefit\?|snooker\ pass\ benefit:|snooker\ pass\ benefits\ program\ provided|snooker–pass\ benefit|a\ snooker\ pass\ benefits|the\ snooker\ pass\ benefits|free\ snooker\ pass\ benefits\ program|includes\ snooker\ pass\ benefit\ program|free\ snooker\ pass\ benefit\ program|snooker\ pass\ benefit\ available|snooker\ pass\ benefits\ available|employee\ snooker\ pass\ benefits\ program|our\ snooker\ pass\ benefit|with\ snooker\ pass\ benefit|snooker\ pass–benefit|snooker\ pass\ benefit\ for\ employees|snooker\ pass\ benefits\ for\ employees|snooker\ pass\ benefit\ for\ all\ employees|snooker\ pass\ benefits\ for\ all\ employees|snooker\ pass\ benefit\ for\ staff|snooker\ pass\ benefits\ for\ staff|snooker\ pass\ benefit\ for\ all\ staff|snooker\ pass\ benefits\ for\ all\ staff|snooker—pass\ benefit|snooker\ pass—benefit|snooker—pass\ benefits|snooker\ pass—benefits|snooker–pass\ benefits|snooker\ pass–benefits|snooker\ pass\-benefits|snooker\-pass\-benefits|snooker\ pass\-benefits\ program|snooker\-pass\ benefits\ program|snooker\-pass\ benefit\ program|snooker\-pass\ benefit\ plan|snooker\-pass\ benefits\ plan|snooker\ pass\ benefit\ programs|snooker\ pass\ benefits\ programs|snooker\ pass\ benefits\-program|snooker–pass\ benefit\ program|snooker—pass\ benefit\ program|a\ snooker\ pass\ benefit\ program|the\ snooker\ pass\ benefit\ program|a\ snooker\ pass\ benefits\ program|snooker–pass–benefit|snooker–pass–benefits|snooker—pass—benefit|snooker\ pass\ benefit\ for\ team|snooker\ pass\ benefits\ for\ team|snooker\ pass\ benefit\ for\ the\ team|snooker\ pass\ benefits\ for\ the\ team|including\ snooker\ pass\ benefit|including\ snooker\ pass\ benefits|includes\ a\ snooker\ pass\ benefit|includes\ the\ snooker\ pass\ benefit|including\ a\ snooker\ pass\ benefit|including\ the\ snooker\ pass\ benefit|your\ snooker\ pass\ benefit|snooker\ pass\ benefit\ packages|snooker\ pass\ benefit\ plans|snooker\ pass\ benefits\ packages|snooker\ pass\ benefits\ plans|snooker\ pass\ benefit\ for\ everyone|snooker\ pass\ benefits\ for\ everyone|snooker\ pass\ benefit\ for\ members|snooker\ pass\ benefit\ for\ workers|snooker—pass—benefits|snooker\ pass\ benefit\ for\ team\ members|snooker\ pass\ benefits\ for\ team\ members|snooker\ pass\ benefit\ for\ colleagues|snooker\ pass\ benefits\ for\ colleagues|snooker\ pass\ benefit\ for\ teammates|snooker\ pass\ benefits\ for\ teammates|snooker\ pass\ benefits\ for\ workers|snooker\ pass\ benefit\ for\ all\ workers|snooker\ pass\ benefit\ for\ personnel|snooker\ pass\ benefits\ for\ personnel|snooker\ pass\ benefits\ for\ all\ workers|snooker\ pass\ benefit\ for\ all\ colleagues|snooker\ pass\ benefits\ for\ all\ colleagues|snooker\ pass\ benefit\ for\ all\ teammates|snooker\ pass\ benefits\ for\ all\ teammates|snooker\ pass\ benefit\ for\ all\ personnel|snooker\ pass\ benefits\ for\ all\ personnel|snooker\ pass\ benefits\ for\ all\ members|snooker\ pass\ benefit\ for\ all\ members|snooker\ pass\ benefit\ program\ for\ employees|snooker\ pass\ benefits\ program\ for\ employees|snooker\ pass\ benefit\ plan\ for\ staff|snooker\ pass\ benefits\ plan\ for\ staff|snooker\ pass\ benefit\ program\ for\ staff|snooker\ pass\ benefit\ plan\ for\ employees|snooker\ pass\ benefits\ program\ for\ staff|snooker\ pass\ benefits\ plan\ for\ employees|snooker\ pass\ benefit\ for\ our\ staff|snooker\ pass\ benefits\ for\ our\ staff|snooker\ pass\ benefit\ for\ our\ team|snooker\ pass\ benefits\ for\ our\ team|snooker\ pass\ benefit\ for\ our\ employees|employee\ snooker\ pass\ benefit\ program|employee\ snooker\ pass\ benefit\ plan|employees\ snooker\ pass\ benefit\ program|staff\ snooker\ pass\ benefit\ program|monthly\ snooker\ pass\ benefit|monthly\ snooker\ pass\ benefits|monthly\ snooker\ pass\ benefit\ program|monthly\ snooker\ pass\ benefits\ program|monthly\ snooker\ pass\ benefit\ plan|monthly\ snooker\ pass\ benefits\ plan|free\ snooker\ pass\ benefit\ plan|free\ snooker\ pass\ benefits\ plan|snooker\ pass\ benefit\ plan\ provided|snooker\ pass\ benefits\ plan\ provided|snooker\ pass\ benefit\ package\ provided|our\ snooker\ pass\ benefits|snooker\-pass\ benefit\ for\ staff|snooker\-pass\ benefits\ for\ staff|snooker\-pass\ benefit\ for\ employees|snooker\-pass\ benefit\ for\ team|snooker\-pass\ benefit\ for\ all\ employees|snooker\-pass\ benefit\ for\ all\ staff|snooker\ pass\ benefit\ for\ contractors|snooker\ pass\ benefits\ for\ contractors|snooker\ pass\ benefit\ scheme|snooker\ pass\ benefits\ scheme|a\ snooker\-pass\-benefit|a\ snooker\-pass\ benefit|a\ snooker\ pass\-benefit|the\ snooker\-pass\-benefit|the\ snooker\-pass\ benefits|the\ snooker\ pass\-benefits|the\ snooker\-pass\-benefits|snooker\-pass\ benefits\ programs|snooker\-pass\-benefits\ programs|snooker\ pass\-benefits\ programs|annual\ snooker\ pass\ benefit|annual\ snooker\ pass\ benefits|annual\ snooker\ pass\ benefit\ program|annual\ snooker\ pass\ benefit\ plan|snooker\ pass\ benefit\ for\ interns|snooker\ pass\ benefits\ for\ interns|snooker\ pass\ benefit\ program\ for\ interns|generous\ snooker\ pass\ benefit|generous\ snooker\ pass\ benefits|snooker\ pass\ benefit\ for\ you|snooker\ pass\ benefits\ for\ you|with\ a\ snooker\ pass\ benefit|with\ a\ snooker\ pass\ benefits|snooker\ pass\ benefit\ program\ for\ team|snooker\ pass\ benefits\ program\ for\ team|snooker\ pass\ benefit\ plan\ for\ team|snooker\ pass\ benefits\ plan\ for\ team|snooker\ pass\ benefit\ program\ for\ the\ team|snooker\ pass\ benefit\ plan\ for\ the\ team|snooker\ pass\ benefit\ program\ for\ our\ team|snooker\ pass\ benefit\ plan\ for\ our\ team|snooker\ pass\ benefit\ package\ for\ team|snooker\ pass\ benefits\ package\ for\ team|snooker\ pass\ benefit\ programs\ for\ team|snooker\ pass\ benefit\ plans\ for\ team|snooker\ pass\ benefit\ for\ new\ hires|snooker\ pass\ benefits\ for\ new\ hires|snooker\ pass\ benefit\ program\ for\ new\ hires|quarterly\ snooker\ pass\ benefit|quarterly\ snooker\ pass\ benefits|quarterly\ snooker\ pass\ benefit\ program|quarterly\ snooker\ pass\ benefit\ plan|snooker\ passs\ benefit|snooker\ passs\ benefits|snooker\ pass\ benefit\ monthly|snooker\ pass\ benefits\ monthly|wellness\ snooker\ pass\ benefit|snooker\ pass\ benefit\.\.\.|snooker\ pass\ benefit\ program\ for\ all\ employees|snooker\ pass\ benefit\ plan\ for\ all\ staff|snooker\ pass\ benefit\ package\ for\ employees|snooker\ pass\ benefit\ program\ for\ contractors|snooker\ pass\ benefit\ scheme\ for\ employees|snooker\ pass\ benefit\ for\ all\ team\ members|snooker\ pass\ benefit\ available\ for\ employees|snooker\ pass\ benefit\ included\ for\ staff|snooker\ pass\ benefit\ stipend|snooker\ pass\ benefit\ of\ \$100|snooker\ pass\ benefits\ program\ for\ all\ employees|snooker\ pass\ benefits\ plan\ for\ all\ staff|free\ monthly\ snooker\ pass\ benefit|free\ monthly\ snooker\ pass\ benefits|monthly\ free\ snooker\ pass\ benefit|free\ weekly\ snooker\ pass\ benefit|free\ annual\ snooker\ pass\ benefit|free\ quarterly\ snooker\ pass\ benefit|weekly\ snooker\ pass\ benefit|weekly\ snooker\ pass\ benefits|daily\ snooker\ pass\ benefit|daily\ snooker\ pass\ benefits|generous\ snooker\ pass\ benefit\ program|generous\ snooker\ pass\ benefits\ program|generous\ snooker\ pass\ benefit\ plan|generous\ snooker\ pass\ benefit\ package|monthly\ snooker\ pass\ benefit\ package|monthly\ snooker\ pass\ benefits\ package|annual\ snooker\ pass\ benefit\ package|quarterly\ snooker\ pass\ benefit\ package|weekly\ snooker\ pass\ benefit\ package|monthly\ snooker\ pass\ stipend\ benefit|snooker\ pass\ benefit\ entitlement|snooker\ pass\ benefits\ entitlement|snooker\ pass\ benefit\ offer|snooker\ pass\ benefits\ offer|snooker\ pass\ benefit\ perk|snooker\ pass\ benefits\ perk|snooker\ pass\ benefit\ available\ for\ staff|snooker\ pass\ benefit\ \(included\)|snooker\ pass\ benefits\ \(included\)|free\ snooker\ pass\ benefit\ for\ staff|free\ snooker\ pass\ benefits\ for\ staff|free\ snooker\ pass\ benefit\ for\ employees|free\ snooker\ pass\ benefits\ for\ employees|free\ snooker\ pass\ benefit\ for\ team|free\ snooker\ pass\ benefit\ for\ all\ staff|free\ snooker\ pass\ benefit\ for\ our\ staff|free\ snooker\ pass\ benefit\ for\ our\ team|our\ snooker\ pass\ benefit\ program|our\ snooker\ pass\ benefits\ program|our\ snooker\ pass\ benefit\ plan|our\ snooker\ pass\ benefits\ plan|our\ snooker\ pass\ benefit\ package|our\ snooker\ pass\ benefits\ package|your\ snooker\ pass\ benefit\ program|your\ snooker\ pass\ benefit\ plan|snooker\ pass\ benefit\ for\ remote\ staff|snooker\ pass\ benefits\ for\ remote\ staff|snooker\ pass\ benefit\ for\ remote\ employees|snooker\ pass\ benefits\ for\ remote\ employees|snooker\ pass\ benefit\ for\ remote\ team|snooker\ pass\ benefit\ for\ remote\ workers|snooker\ pass\ benefit\ for\ remote\ team\ members|remote\ snooker\ pass\ benefit|remote\ snooker\ pass\ benefits|remote\ snooker\ pass\ benefit\ program|snooker\ pass\ benefit\ for\ hybrid\ staff|snooker\ pass\ benefit\ for\ hybrid\ employees|hybrid\ snooker\ pass\ benefit|snooker\ pass\ benefit\ for\ on\-site\ staff|staff\ snooker\ pass\ benefit|staff\ snooker\ pass\ benefits|snooker\ pass\ benefit\ schemes|snooker\ pass\ benefits\ schemes|snooker\ pass\ benefit\ of\ \$50|snooker\ pass\ benefits\ of\ \$50|snooker\ pass\ benefit\ of\ \$25|snooker\ pass\ benefit\ of\ \$200|monthly\ free\ snooker\ pass\ benefits|free\ monthly\ snooker\ pass\ benefit\ program|with\ snooker\ pass\ benefits|with\ the\ snooker\ pass\ benefit|with\ the\ snooker\ pass\ benefits|our\ snooker\ pass\ benefit\ for\ staff|our\ snooker\ pass\ benefits\ for\ staff|our\ snooker\ pass\ benefit\ for\ employees|our\ snooker\ pass\ benefit\ for\ team|your\ snooker\ pass\ benefit\ for\ staff|snooker\ pass\ benefits\ provided|snooker\ pass\ benefit\ provided\ for\ staff|weekly\ snooker\ pass\ benefit\ program|weekly\ snooker\ pass\ benefits\ program|weekly\ snooker\ pass\ benefit\ plan|daily\ snooker\ pass\ benefit\ program|snooker\ pass\ benefit\ for\ part\-timers|snooker\ pass\ benefits\ for\ part\-timers|snooker\ pass\ benefit\ for\ part\-time\ staff|snooker\ pass\ benefit\ for\ full\-time\ staff|complimentary\ snooker\ pass\ benefit|complimentary\ snooker\ pass\ benefits|snooker\ pass\ benefit\ for\ vendors|snooker\ pass\ benefits\ for\ vendors|snooker\ pass\ benefit\ onsite|snooker\ pass\ benefits\ onsite|snooker\ pass\ benefit\ on\-site|snooker\ pass\ benefit\ for\ seasonal\ staff|snooker\ pass\ benefits\ for\ seasonal\ staff|snooker\ pass\ benefit\ for\ temporary\ staff|snooker\ pass\ benefits\ for\ temporary\ staff|snooker\ pass\ benefit\ for\ contract\ staff|snooker\ pass\ benefits\ for\ contract\ staff|snooker\ pass\ benefits\ for\ on\-site\ staff|snooker\ pass\ benefits\ for\ on\-site\ employees|snooker\ pass\ benefits\ for\ hybrid\ staff|snooker\ pass\ benefits\ for\ hybrid\ employees|snooker\ pass\ benefit\ for\ hybrid\ team|snooker\ pass\ benefits\ for\ hybrid\ team|snooker\ pass\ benefits\ for\ remote\ workers|snooker\ pass\ benefit\ for\ on\-site\ team|snooker\ pass\ benefits\ for\ on\-site\ team|snooker\ pass\ benefit\ for\ on\-site\ workers|snooker\ pass\ benefits\ for\ on\-site\ workers|snooker\ pass\ benefit\ included\ for\ everyone|snooker\ pass\ benefits\ included\ for\ everyone|snooker\ pass\ benefit\ \(free\)|snooker\ pass\ benefits\ \(free\)|snooker\ pass\ benefit\ for\ seasonal\ employees|snooker\ pass\ benefit\ for\ temporary\ employees|seasonal\ snooker\ pass\ benefit|temporary\ snooker\ pass\ benefit|snooker\ pass\ benefit\ for\ seasonal\ workers|snooker\ pass\ benefits\ for\ seasonal\ workers|snooker\ pass\ benefit\ for\ contract\ workers|snooker\ pass\ benefits\ for\ contract\ workers|snooker\ pass\ benefit\ for\ hybrid\ workers|snooker\ pass\ benefits\ for\ hybrid\ workers|snooker\ pass\ benefit\ options|snooker\ pass\ benefits\ options|snooker\ pass\ benefit\ option|snooker\ pass\ benefit\ for\ volunteers|snooker\ pass\ benefits\ for\ volunteers|snooker\ pass\ benefits\?|snooker\ pass\ benefits:|snooker\ pass\ benefits\.|snooker\ pass\ benefits!|snooker\ pass\ benefits\)|snooker\ pass\ benefit\ included\ for\ all|employees\ snooker\ pass\ benefit|employees\ snooker\ pass\ benefits|a\ snooker\ pass\ benefit\ for\ employees|a\ snooker\ pass\ benefit\ for\ staff|the\ snooker\ pass\ benefit\ for\ employees|the\ snooker\ pass\ benefit\ for\ staff|snooker\ pass\ benefit\ for\ the\ whole\ team|snooker\ pass\ benefits\ for\ the\ whole\ team|snooker\ pass\ benefit\ for\ everybody|snooker\ pass\ benefits\ for\ everybody|paid\ snooker\ pass\ benefit|paid\ snooker\ pass\ benefits|snooker\ pass\ benefit\ reimbursement|snooker\ pass\ benefits\ reimbursement|snooker\ pass\ benefit\ for\ new\ staff|snooker\ pass\ benefits\ for\ new\ staff|includes\ a\ generous\ snooker\ pass\ benefit|includes\ generous\ snooker\ pass\ benefit|snooker\ pass\ benefit\ for\ new\ employees|snooker\ pass\ benefits\ for\ new\ employees|snooker\ pass\ benefit\ for\ all|snooker\ pass\ benefits\ for\ all|snooker\ pass\ benefit\ for\ the\ staff|snooker\ pass\ benefits\ for\ the\ staff|snooker\ pass\ benefit\ for\ the\ employees|snooker\ pass\ benefits\ for\ the\ employees|snooker\ pass\ benefit\ for\ people|snooker\ pass\ benefits\ for\ people|snooker\ pass\ benefit\ for\ the\ office|snooker\ pass\ benefits\ for\ the\ office|offers\ snooker\ pass\ benefit|offers\ snooker\ pass\ benefits|snooker\ pass\ benefit\ at\ no\ cost|snooker\ pass\ benefits\ at\ no\ cost|snooker\ pass\ benefit\ annually|snooker\ pass\ benefits\ annually|snooker\ pass\ benefit\ yearly|snooker\ pass\ benefits\ yearly|snooker\ pass\ benefit\ for\ staff\ members|snooker\ pass\ benefits\ for\ staff\ members|snooker\ pass\ benefit\ of\ \$75|snooker\ pass\ benefit\ of\ \$150|snooker\ pass\ benefit\ of\ \$1000|yearly\ snooker\ pass\ benefit|yearly\ snooker\ pass\ benefits|we\ offer\ a\ snooker\ pass\ benefit|we\ offer\ snooker\ pass\ benefit|snooker\ pass\ benefit\ applies|snooker\ pass\ benefits\ apply|snooker\ pass\ benefit\ eligibility|snooker\ pass\ benefits\ eligibility|snooker\ pass\ benefit\ for\ freelancers|snooker\ pass\ benefits\ for\ freelancers|snooker\ pass\ benefit\ for\ gig\ workers|snooker\ pass\ benefit\ for\ shift\ workers|snooker\ pass\ benefit\ for\ night\ staff|snooker\ pass\ benefit\ for\ weekend\ staff|snooker\ pass\ benefit\ for\ hourly\ staff|snooker\ pass\ benefit\ for\ managers|snooker\ pass\ benefit\ for\ directors|snooker\ pass\ benefit\ for\ drivers|snooker\ pass\ benefit\ for\ nurses|snooker\ pass\ benefit\ for\ trainees|snooker\ pass\ benefit\ for\ part\-time\ workers|snooker\ pass\ benefits\ for\ part\-time\ workers|snooker\ pass\ benefit\ for\ full\-time\ workers|snooker\ pass\ benefits\ for\ full\-time\ workers|snooker\ pass\ benefit\ for\ our\ contractors|snooker\ pass\ benefits\ for\ our\ contractors|snooker\ pass\ benefit\ of\ \$250|snooker\ pass\ benefit\ of\ \$300|snooker\ pass\ benefit\ worth\ \$100|snooker\ pass\ benefit\ worth\ \$500|snooker\ pass\ benefit\ up\ to\ \$100|snooker\ pass\ benefits\ up\ to\ \$100|snooker\ pass\ benefit\ \(monthly\)|snooker\ pass\ benefits\ \(monthly\)|snooker\ pass\ benefit\ \(remote\)|snooker\ pass\ benefit\ \(for\ employees\)|snooker\ pass\ benefit\ subsidy|snooker\ pass\ benefit\ discount|snooker\ pass\ benefit\ voucher|subsidized\ snooker\ pass\ benefit|subsidized\ snooker\ pass\ benefits|company\ snooker\ pass\ benefit|company\ snooker\ pass\ benefits|snooker\ pass\ benefit\ –\ program|snooker\ pass\ benefit\ –\ included|snooker\ pass\ benefit!!|snooker\ pass\ benefits!!|snooker\ pass\ benefit!\?|snooker\ pass\ benefit\ for\ students|snooker\ pass\ benefits\ for\ students|snooker\ pass\ benefit\ for\ learners|snooker\ pass\ benefits\ for\ learners|snooker\ pass\ benefit\ for\ pupils|snooker\ pass\ benefit\ for\ teachers|snooker\ pass\ benefit\ for\ parents|snooker\ pass\ benefit\ for\ graduates|snooker\ pass\ benefit\ for\ alumni|snooker\ pass\ benefit\ for\ a\ student|student\ snooker\ pass\ benefit|student\ snooker\ pass\ benefits|snooker\ pass\ benefit\ credit|snooker\ pass\ benefits\ credit|snooker\ pass\ benefit\ credits|snooker\ pass\ benefit\ worth\ \$250|snooker\ pass\ benefits\ worth\ \$250|snooker\ pass\ benefit\ worth\ \$50|snooker\ pass\ benefit\ worth\ \$200|snooker\ pass\ benefit\ worth\ \$75|snooker\ pass\ benefit\ worth\ \$150|snooker\ pass\ benefit\ of\ \$500|snooker\ pass\ benefits\ of\ \$500|snooker\ pass\ benefit\ up\ to\ \$250|snooker\ pass\ benefits\ up\ to\ \$250|snooker\ pass\ benefit\ allowance|snooker\ pass\ benefits\ allowance|snooker\ pass\ benefit\ cashback|snooker\ pass\ benefit\ rebate|snooker\ pass\ benefit\ refund|snooker\ pass\ benefit\-programs|snooker\ pass\ benefits\-programs|snooker\ pass\ benefit\-plans|snooker\ pass\ benefit\-packages|snooker\ pass\ benefit–program|snooker\ pass\ benefit–programs|snooker\ pass\ benefit–plan|snooker\ pass\ benefit–plans|snooker\ pass\ benefit–package|snooker\ pass\ benefit–packages|snooker\ pass\ benefits–program|snooker\ pass\ benefits–programs|snooker\ pass\ benefit—program|snooker\ pass\ benefit—programs|snooker\ pass\ benefit—plan|snooker\ pass\ benefit—package|snooker\ pass\ benefit\ \(staff\)|snooker\ pass\ benefits\ \(staff\)|snooker\ pass\ benefit\ \(employees\)|snooker\ pass\ benefit\ \(team\)|snooker\ pass\ benefit\ \(all\ staff\)|snooker\ pass\ benefit\ \(everyone\)|snooker\ pass\ benefit\ \(for\ staff\)|no\ snooker\ pass\ benefit|no\ snooker\ pass\ benefits|snooker\ pass\ benefit\ policy|snooker\ pass\ benefits\ policy|snooker\ pass\ benefit\ policies|snooker\ pass\ benefits–plan|snooker\ pass\ benefits–plans|snooker\ pass\ benefits–package|snooker\ pass\ benefits–packages|snooker\ pass\ benefits—program|snooker\ pass\ benefits—programs|snooker\ pass\ benefits—plan|snooker\ pass\ benefits—plans|snooker\ pass\ benefits—package|snooker\ pass\ benefits—packages|snooker\ pass\ benefit—plans|snooker\ pass\ benefit—packages|snooker\ pass\ benefit\-perk|snooker\ pass\ benefit\-perks|snooker\ pass\ benefits\-perk|snooker\ pass\ benefit\-scheme|snooker\ pass\ benefit\-schemes|snooker\ pass\ benefit\-option|snooker\ pass\ benefit\-options|snooker\ pass\ benefit\-policy|snooker\ pass\ benefit\-policies|snooker\ pass\ benefit\-entitlement|snooker\ pass\ benefit\-reimbursement|snooker\ pass\ benefit\-stipend|snooker\ pass\ benefit\-allowance|a\ snooker\ pass\ benefit\ plan|a\ snooker\ pass\ benefit\ plans|a\ snooker\ pass\ benefit\ package|a\ snooker\ pass\ benefit\ packages|a\ snooker\ pass\ benefits\ plan|a\ snooker\ pass\ benefits\ package|a\ snooker\ pass\ benefit\ perk|a\ snooker\ pass\ benefit\ scheme|a\ snooker\ pass\ benefit\ policy|the\ snooker\ pass\ benefit\ plan|the\ snooker\ pass\ benefit\ package|the\ snooker\ pass\ benefits\ plan|the\ snooker\ pass\ benefits\ package|the\ snooker\ pass\ benefit\ perk|the\ snooker\ pass\ benefit\ scheme|snooker\ pass\ benefit\ today|snooker\ pass\ benefits\ today|snooker\ pass\ benefit\ now|snooker\ pass\ benefits\ now|snooker\ pass\ benefit\ plan\ today|snooker\ pass\ benefit\ program\ today|snooker\ pass\ benefit\ of\ \$400|snooker\ pass\ benefits\ of\ \$400|snooker\ pass\ benefit\ worth\ \$400|snooker\ pass\ benefits\ worth\ \$400|snooker\ pass\ benefit\ up\ to\ \$400|snooker\ pass\ benefits\ up\ to\ \$400|snooker\ pass\ benefit\ of\ \$600|snooker\ pass\ benefits\ of\ \$600|snooker\ pass\ benefit\ worth\ \$600|snooker\ pass\ benefits\ worth\ \$600|snooker\ pass\ benefit\ up\ to\ \$600|snooker\ pass\ benefits\ up\ to\ \$600|snooker\ pass\ benefit\ of\ \$800|snooker\ pass\ benefits\ of\ \$800|snooker\ pass\ benefit\ worth\ \$800|snooker\ pass\ benefits\ worth\ \$800|snooker\ pass\ benefit\ up\ to\ \$800|snooker\ pass\ benefits\ up\ to\ \$800|snooker\ pass\ benefit\ for\ dads|snooker\ pass\ benefits\ for\ dads|snooker\ pass\ benefit\ for\ fathers|snooker\ pass\ benefits\ for\ fathers|snooker\ pass\ benefits\ for\ parents|snooker\ pass\ benefit\ for\ crew|snooker\ pass\ benefits\ for\ crew|snooker\ pass\ benefit\ for\ aides|snooker\ pass\ benefits\ for\ aides|snooker\ pass\ benefit\ for\ temps|snooker\ pass\ benefits\ for\ temps|snooker\ pass\ benefit\ for\ helpers|snooker\ pass\ benefits\ for\ helpers|snooker\ pass\ benefit\ for\ apprentices|snooker\ pass\ benefits\ for\ apprentices|snooker\ pass\ benefit\ for\ applicants|snooker\ pass\ benefits\ for\ applicants|snooker\ pass\ benefit\ for\ candidates|snooker\ pass\ benefits\ for\ candidates|snooker\ pass\ benefit\ for\ executives|snooker\ pass\ benefits\ for\ executives|snooker\ pass\ benefit\ bonus|snooker\ pass\ benefits\ bonus|snooker\ pass\ benefit\ grant|snooker\ pass\ benefits\ grant|snooker\ pass\ benefit\ points|snooker\ pass\ benefits\ points|snooker\ pass\ benefit\ reward|snooker\ pass\ benefits\ reward|snooker\ pass\ benefit\ coverage|snooker\ pass\ benefits\ coverage|snooker\ pass\ benefit\ fund|snooker\ pass\ benefits\ fund|snooker\ pass\ benefit\ support|snooker\ pass\ benefits\ support|additional\ snooker\ pass\ benefit|additional\ snooker\ pass\ benefits|extra\ snooker\ pass\ benefit|extra\ snooker\ pass\ benefits|snooker\ pass\ benefit\ \$400|snooker\ pass\ benefits\ \$400|snooker\ pass\ benefit\ \$600|snooker\ pass\ benefits\ \$600|snooker\ pass\ benefit\ \$800|snooker\ pass\ benefits\ \$800|snooker\ pass\ benefit\ \$900|snooker\ pass\ benefits\ \$900|snooker\ pass\ benefit\ of\ \$900|snooker\ pass\ benefits\ of\ \$900|snooker\ pass\ benefit\ worth\ \$900|snooker\ pass\ benefits\ worth\ \$900|snooker\ pass\ benefit\ up\ to\ \$900|snooker\ pass\ benefits\ up\ to\ \$900|snooker\ pass\ benefit\ for\ moms|snooker\ pass\ benefits\ for\ moms|snooker\ pass\ benefit\ for\ mothers|snooker\ pass\ benefits\ for\ mothers|snooker\ pass\ benefit\ for\ kids|snooker\ pass\ benefits\ for\ kids|snooker\ pass\ benefit\ for\ children|snooker\ pass\ benefits\ for\ children|snooker\ pass\ benefit\ for\ seniors|snooker\ pass\ benefits\ for\ seniors|snooker\ pass\ benefit\ for\ retirees|snooker\ pass\ benefits\ for\ retirees|snooker\ pass\ benefit\ for\ veterans|snooker\ pass\ benefits\ for\ veterans|snooker\ pass\ benefit\ for\ spouses|snooker\ pass\ benefits\ for\ spouses|snooker\ pass\ benefit\ for\ partners|snooker\ pass\ benefits\ for\ partners|snooker\ pass\ benefit\ for\ families|snooker\ pass\ benefits\ for\ families|snooker\ pass\ benefit\ for\ dependents|snooker\ pass\ benefits\ for\ dependents|snooker\ pass\ benefit\ card|snooker\ pass\ benefits\ card|snooker\ pass\ benefit\ pass|snooker\ pass\ benefits\ pass|snooker\ pass\ benefit\ access|snooker\ pass\ benefits\ access|snooker\ pass\ benefit\ entry|snooker\ pass\ benefits\ entry|snooker\ pass\ benefit\ \$1000|snooker\ pass\ benefits\ \$1000|snooker\ pass\ benefit\ worth\ \$1000|snooker\ pass\ benefits\ worth\ \$1000|snooker\ pass\ benefit\ up\ to\ \$1000|snooker\ pass\ benefits\ up\ to\ \$1000|snooker\ pass\ benefit\ \$125|snooker\ pass\ benefits\ \$125|snooker\ pass\ benefit\ \$175|snooker\ pass\ benefits\ \$175|snooker\ pass\ benefit\ for\ grandparents|snooker\ pass\ benefits\ for\ grandparents|snooker\ pass\ benefit\ for\ toddlers|snooker\ pass\ benefits\ for\ toddlers|snooker\ pass\ benefit\ for\ infants|snooker\ pass\ benefits\ for\ infants|snooker\ pass\ benefit\ for\ babies|snooker\ pass\ benefits\ for\ babies|snooker\ pass\ benefit\ for\ teens|snooker\ pass\ benefits\ for\ teens|snooker\ pass\ benefit\ for\ teenagers|snooker\ pass\ benefits\ for\ teenagers|snooker\ pass\ benefit\ for\ adults|snooker\ pass\ benefits\ for\ adults|snooker\ pass\ benefit\ for\ women|snooker\ pass\ benefits\ for\ women|snooker\ pass\ benefit\ for\ men|snooker\ pass\ benefits\ for\ men|snooker\ pass\ benefit\ for\ girls|snooker\ pass\ benefits\ for\ girls|snooker\ pass\ benefit\ for\ boys|snooker\ pass\ benefits\ for\ boys|snooker\ pass\ benefit\ ticket|snooker\ pass\ benefits\ ticket|snooker\ pass\ benefits\ voucher|snooker\ pass\ benefit\ membership|snooker\ pass\ benefits\ membership|snooker\ pass\ benefit\ subscription|snooker\ pass\ benefits\ subscription|snooker\ pass\ benefit\ \$1500|snooker\ pass\ benefits\ \$1500|snooker\ pass\ benefit\ worth\ \$1500|snooker\ pass\ benefits\ worth\ \$1500|snooker\ pass\ benefit\ up\ to\ \$1500|snooker\ pass\ benefits\ up\ to\ \$1500|snooker\ pass\ benefit\ \$225|snooker\ pass\ benefits\ \$225|snooker\ pass\ benefit\ \$275|snooker\ pass\ benefits\ \$275|snooker\ pass\ benefit\ is\ included|snooker\ pass\ benefits\ are\ included|snooker\ pass\ benefit\ is\ provided|snooker\ pass\ benefits\ are\ provided|snooker\ pass\ benefit\ \-\ included|snooker\ pass\ benefits\ \-\ included|snooker\ pass\ benefit\ \-\ provided|snooker\ pass\ benefits\ \-\ provided|a\ monthly\ snooker\ pass\ benefit|a\ monthly\ snooker\ pass\ benefits|the\ monthly\ snooker\ pass\ benefit|snooker\ pass\ benefit\ per\ month|snooker\ pass\ benefits\ per\ month|snooker\ pass\ benefit\ per\ year|snooker\ pass\ benefits\ per\ year|snooker\ pass\ benefit\ \(worth\ \$100\)|snooker\ pass\ benefits\ \(worth\ \$100\)|snooker\ pass\ benefit\ \&\ more|snooker\ pass\ benefits\ \&\ more|snooker\ pass\ benefit\ from\ day\ one|snooker\ pass\ benefits\ from\ day\ one|snooker\ pass\ benefit\ for\ every\ employee|snooker\ pass\ benefits\ for\ every\ employee|snooker\ pass\ benefit\ for\ each\ employee|snooker\ pass\ benefits\ for\ each\ employee|snooker\ pass\ benefit\ for\ every\ worker|snooker\ pass\ benefits\ for\ every\ worker|snooker\ pass\ benefit\ for\ each\ worker|snooker\ pass\ benefits\ for\ each\ worker|snooker\ pass\ benefit\ for\ employee|snooker\ pass\ benefits\ for\ employee|snooker\ pass\ benefit\ for\ worker|snooker\ pass\ benefits\ for\ worker|snooker\ pass\ benefit\ for\ all\ the\ staff|snooker\ pass\ benefits\ for\ all\ the\ staff|snooker\ pass\ benefit\ for\ all\ the\ employees|snooker\ pass\ benefits\ for\ all\ the\ employees|snooker\ pass\ benefit\ perks|snooker\ pass\ benefits\ perks|snooker\ pass\ benefit\ weekly|snooker\ pass\ benefits\ weekly|snooker\ pass\ benefit\ \$700|snooker\ pass\ benefits\ \$700|snooker\ pass\ benefit\ \$500|snooker\ pass\ benefits\ \$500|snooker\ pass\ benefit\ worth\ \$950|snooker\ pass\ benefits\ worth\ \$950|snooker\ pass\ benefit\ worth\ \$700|snooker\ pass\ benefits\ worth\ \$700|snooker\ pass\ benefit\ up\ to\ \$700|snooker\ pass\ benefits\ up\ to\ \$700|snooker\ pass\ benefit\ for\ sons|snooker\ pass\ benefits\ for\ sons|snooker\ pass\ benefit\ for\ daughters|snooker\ pass\ benefits\ for\ daughters|snooker\ pass\ benefit\ for\ siblings|snooker\ pass\ benefits\ for\ siblings|snooker\ pass\ benefit\ for\ brothers|snooker\ pass\ benefits\ for\ brothers|snooker\ pass\ benefit\ for\ sisters|snooker\ pass\ benefits\ for\ sisters|snooker\ pass\ benefit\ for\ husbands|snooker\ pass\ benefits\ for\ husbands|snooker\ pass\ benefit\ for\ wives|snooker\ pass\ benefits\ for\ wives|snooker\ pass\ benefit\ for\ grandchildren|snooker\ pass\ benefits\ for\ grandchildren|snooker\ pass\ benefit\ for\ nieces|snooker\ pass\ benefits\ for\ nieces|snooker\ pass\ benefit\ for\ nephews|snooker\ pass\ benefits\ for\ nephews|snooker\ pass\ benefit\ for\ uncles|snooker\ pass\ benefits\ for\ uncles|snooker\ pass\ benefit\ for\ aunts|snooker\ pass\ benefits\ for\ aunts|snooker\ pass\ benefit\ for\ cousins|snooker\ pass\ benefits\ for\ cousins|snooker\ pass\ benefit\ wallet|snooker\ pass\ benefits\ wallet|snooker\ pass\ benefit\ gift|snooker\ pass\ benefits\ gift|snooker\ pass\ benefit\ coupon|snooker\ pass\ benefits\ coupon|snooker\ pass\ benefit\ deal|snooker\ pass\ benefits\ deal|snooker\ pass\ benefit\ credit\ card|snooker\ pass\ benefits\ credit\ card|snooker\ pass\ benefit\ gift\ card|snooker\ pass\ benefits\ gift\ card|snooker\ pass\ benefit\ \$2000|snooker\ pass\ benefits\ \$2000|snooker\ pass\ benefit\ worth\ \$2000|snooker\ pass\ benefits\ worth\ \$2000|snooker\ pass\ benefit\ up\ to\ \$2000|snooker\ pass\ benefits\ up\ to\ \$2000|snooker\ pass\ benefit\ \$325|snooker\ pass\ benefits\ \$325|snooker\ pass\ benefit\ \$375|snooker\ pass\ benefits\ \$375|snooker\ pass\ benefit…|snooker\ pass\ benefits…|snooker\ pass\ benefit\ …|snooker\ pass\ benefits\ …|snooker\ pass\ benefit\-|snooker\ pass\ benefits\-|snooker\ pass\ benefit\ \-|snooker\ pass\ benefits\ \-|snooker\ pass\ benefit–|snooker\ pass\ benefits–|snooker\ pass\ benefit—|snooker\ pass\ benefits—|snooker\ pass\ benefit\ wallet\ for\ employees|snooker\ pass\ benefits\ wallet\ for\ employees|snooker\ pass\ benefit\ wallet\ for\ staff|snooker\ pass\ benefits\ wallet\ for\ staff|snooker\ pass\ benefit\ for\ in\-laws|snooker\ pass\ benefits\ for\ in\-laws|snooker\ pass\ benefit\ for\ stepchildren|snooker\ pass\ benefits\ for\ stepchildren|snooker\ pass\ benefit\ for\ stepkids|snooker\ pass\ benefits\ for\ stepkids|snooker\ pass\ benefit\ for\ foster\ children|snooker\ pass\ benefits\ for\ foster\ children|snooker\ pass\ benefit\ for\ adopted\ children|snooker\ pass\ benefits\ for\ adopted\ children|snooker\ pass\ benefit\ for\ godchildren|snooker\ pass\ benefits\ for\ godchildren|snooker\ pass\ benefit\ for\ grandsons|snooker\ pass\ benefits\ for\ grandsons|snooker\ pass\ benefit\ for\ granddaughters|snooker\ pass\ benefits\ for\ granddaughters|snooker\ pass\ benefit\ for\ great\-grandchildren|snooker\ pass\ benefits\ for\ great\-grandchildren|snooker\ pass\ benefit\ for\ parents\-in\-law|snooker\ pass\ benefits\ for\ parents\-in\-law|snooker\ pass\ benefit\ for\ mothers\-in\-law|snooker\ pass\ benefits\ for\ mothers\-in\-law|snooker\ pass\ benefit\ for\ fathers\-in\-law|snooker\ pass\ benefits\ for\ fathers\-in\-law|snooker\ pass\ benefit\ for\ sisters\-in\-law|snooker\ pass\ benefits\ for\ sisters\-in\-law|snooker\ pass\ benefit\ for\ brothers\-in\-law|snooker\ pass\ benefits\ for\ brothers\-in\-law|snooker\ pass\ benefit\ check|snooker\ pass\ benefits\ check|snooker\ pass\ benefit\ payout|snooker\ pass\ benefits\ payout|snooker\ pass\ benefit\ app|snooker\ pass\ benefits\ app|snooker\ pass\ benefit\ portal|snooker\ pass\ benefits\ portal|snooker\ pass\ benefit\ account|snooker\ pass\ benefits\ account|snooker\ pass\ benefit\ balance|snooker\ pass\ benefits\ balance|snooker\ pass\ benefit\ \$2500|snooker\ pass\ benefits\ \$2500|snooker\ pass\ benefit\ worth\ \$2500|snooker\ pass\ benefits\ worth\ \$2500|snooker\ pass\ benefit\ up\ to\ \$2500|snooker\ pass\ benefits\ up\ to\ \$2500|snooker\ pass\ benefit\ \$100|snooker\ pass\ benefits\ \$100|snooker\ pass\ benefit\ \$425|snooker\ pass\ benefits\ \$425|snooker\ pass\ benefit\ \$475|snooker\ pass\ benefits\ \$475|snooker\ pass\ benefit\ each\ month|snooker\ pass\ benefits\ each\ month|snooker\ pass\ benefit\ every\ month|snooker\ pass\ benefits\ every\ month|snooker\ pass\ benefit\ each\ year|snooker\ pass\ benefits\ each\ year|snooker\ pass\ benefit\ every\ year|snooker\ pass\ benefits\ every\ year|snooker\ pass\ benefit\ each\ week|snooker\ pass\ benefits\ each\ week|snooker\ pass\ benefit\ every\ week|snooker\ pass\ benefits\ every\ week|snooker\ pass\ benefit\ each\ day|snooker\ pass\ benefits\ each\ day|snooker\ pass\ benefit\ every\ day|snooker\ pass\ benefits\ every\ day|snooker\ pass\ benefit\ per\ week|snooker\ pass\ benefits\ per\ week|snooker\ pass\ benefit\ per\ day|snooker\ pass\ benefits\ per\ day|snooker\ pass\ benefit;|snooker\ pass\ benefits;|snooker\ pass\ benefit,|snooker\ pass\ benefits,|snooker\ pass\ benefit\ check\ for\ employees|snooker\ pass\ benefits\ check\ for\ employees|snooker\ pass\ benefit\ account\ for\ staff|snooker\ pass\ benefits\ account\ for\ staff|free\ snooker\ pass\ benefits\ for\ all\ staff|free\ snooker\ pass\ benefit\ for\ all\ employees|free\ snooker\ pass\ benefits\ for\ all\ employees|free\ snooker\ pass\ benefits\ for\ team|free\ snooker\ pass\ benefit\ for\ volunteers|free\ snooker\ pass\ benefits\ for\ volunteers|free\ snooker\ pass\ benefit\ for\ workers|free\ snooker\ pass\ benefits\ for\ workers|free\ snooker\ pass\ benefit\ for\ everyone|free\ snooker\ pass\ benefits\ for\ everyone|free\ snooker\ pass\ benefit\ for\ team\ members|free\ snooker\ pass\ benefits\ for\ team\ members|free\ snooker\ pass\ benefit\ for\ colleagues|free\ snooker\ pass\ benefits\ for\ colleagues|includes\ snooker\ pass\ benefit\ for\ staff|includes\ snooker\ pass\ benefits\ for\ staff|includes\ snooker\ pass\ benefit\ for\ employees|includes\ snooker\ pass\ benefits\ for\ employees|includes\ snooker\ pass\ benefit\ for\ all\ staff|includes\ snooker\ pass\ benefits\ for\ all\ staff|includes\ snooker\ pass\ benefit\ for\ all\ employees|includes\ snooker\ pass\ benefits\ for\ all\ employees|includes\ snooker\ pass\ benefit\ for\ team|includes\ snooker\ pass\ benefits\ for\ team|includes\ snooker\ pass\ benefit\ for\ volunteers|includes\ snooker\ pass\ benefits\ for\ volunteers|includes\ snooker\ pass\ benefit\ for\ workers|includes\ snooker\ pass\ benefits\ for\ workers|includes\ snooker\ pass\ benefit\ for\ everyone|includes\ snooker\ pass\ benefits\ for\ everyone|includes\ snooker\ pass\ benefit\ for\ team\ members|includes\ snooker\ pass\ benefits\ for\ team\ members|includes\ snooker\ pass\ benefit\ for\ colleagues|includes\ snooker\ pass\ benefits\ for\ colleagues|with\ snooker\ pass\ benefit\ for\ staff|with\ snooker\ pass\ benefits\ for\ staff|with\ snooker\ pass\ benefit\ for\ employees|with\ snooker\ pass\ benefits\ for\ employees|with\ snooker\ pass\ benefit\ for\ all\ staff|with\ snooker\ pass\ benefits\ for\ all\ staff|with\ snooker\ pass\ benefit\ for\ all\ employees|with\ snooker\ pass\ benefits\ for\ all\ employees|with\ snooker\ pass\ benefit\ for\ team|with\ snooker\ pass\ benefits\ for\ team|with\ snooker\ pass\ benefit\ for\ volunteers|with\ snooker\ pass\ benefits\ for\ volunteers|with\ snooker\ pass\ benefit\ for\ workers|with\ snooker\ pass\ benefits\ for\ workers|with\ snooker\ pass\ benefit\ for\ everyone|with\ snooker\ pass\ benefits\ for\ everyone|with\ snooker\ pass\ benefit\ for\ team\ members|with\ snooker\ pass\ benefits\ for\ team\ members|with\ snooker\ pass\ benefit\ for\ colleagues|with\ snooker\ pass\ benefits\ for\ colleagues|our\ snooker\ pass\ benefits\ for\ employees|our\ snooker\ pass\ benefit\ for\ all\ staff|our\ snooker\ pass\ benefits\ for\ all\ staff|our\ snooker\ pass\ benefit\ for\ all\ employees|our\ snooker\ pass\ benefits\ for\ all\ employees|our\ snooker\ pass\ benefits\ for\ team|our\ snooker\ pass\ benefit\ for\ volunteers|our\ snooker\ pass\ benefits\ for\ volunteers|our\ snooker\ pass\ benefit\ for\ workers|our\ snooker\ pass\ benefits\ for\ workers|our\ snooker\ pass\ benefit\ for\ everyone|our\ snooker\ pass\ benefits\ for\ everyone|our\ snooker\ pass\ benefit\ for\ team\ members|our\ snooker\ pass\ benefits\ for\ team\ members|our\ snooker\ pass\ benefit\ for\ colleagues|our\ snooker\ pass\ benefits\ for\ colleagues|your\ snooker\ pass\ benefits\ for\ staff|your\ snooker\ pass\ benefit\ for\ employees|your\ snooker\ pass\ benefits\ for\ employees|your\ snooker\ pass\ benefit\ for\ all\ staff|your\ snooker\ pass\ benefits\ for\ all\ staff|your\ snooker\ pass\ benefit\ for\ all\ employees|your\ snooker\ pass\ benefits\ for\ all\ employees|your\ snooker\ pass\ benefit\ for\ team|your\ snooker\ pass\ benefits\ for\ team|your\ snooker\ pass\ benefit\ for\ volunteers|your\ snooker\ pass\ benefits\ for\ volunteers|your\ snooker\ pass\ benefit\ for\ workers|your\ snooker\ pass\ benefits\ for\ workers|your\ snooker\ pass\ benefit\ for\ everyone|your\ snooker\ pass\ benefits\ for\ everyone|your\ snooker\ pass\ benefit\ for\ team\ members|your\ snooker\ pass\ benefits\ for\ team\ members|your\ snooker\ pass\ benefit\ for\ colleagues|your\ snooker\ pass\ benefits\ for\ colleagues|snooker\ pass\ benefit\ for\ widows|snooker\ pass\ benefits\ for\ widows|snooker\ pass\ benefit\ for\ widowers|snooker\ pass\ benefits\ for\ widowers|snooker\ pass\ benefit\ for\ orphans|snooker\ pass\ benefits\ for\ orphans|snooker\ pass\ benefit\ for\ foster\ parents|snooker\ pass\ benefits\ for\ foster\ parents|snooker\ pass\ benefit\ for\ single\ parents|snooker\ pass\ benefits\ for\ single\ parents|snooker\ pass\ benefit\ for\ new\ parents|snooker\ pass\ benefits\ for\ new\ parents|snooker\ pass\ benefit\ for\ expecting\ mothers|snooker\ pass\ benefits\ for\ expecting\ mothers|snooker\ pass\ benefit\ for\ pregnant\ women|snooker\ pass\ benefits\ for\ pregnant\ women|snooker\ pass\ benefit\ helpline|snooker\ pass\ benefits\ helpline|snooker\ pass\ benefit\ hotline|snooker\ pass\ benefits\ hotline|snooker\ pass\ benefit\ center|snooker\ pass\ benefits\ center|snooker\ pass\ benefit\ centre|snooker\ pass\ benefits\ centre|snooker\ pass\ benefit\ office|snooker\ pass\ benefits\ office|snooker\ pass\ benefit\ desk|snooker\ pass\ benefits\ desk|snooker\ pass\ benefit\ line|snooker\ pass\ benefits\ line|snooker\ pass\ benefit\ \$3000|snooker\ pass\ benefits\ \$3000|snooker\ pass\ benefit\ worth\ \$3000|snooker\ pass\ benefits\ worth\ \$3000|snooker\ pass\ benefit\ up\ to\ \$3000|snooker\ pass\ benefits\ up\ to\ \$3000|snooker\ pass\ benefit\ \$525|snooker\ pass\ benefits\ \$525|snooker\ pass\ benefit\ \$575|snooker\ pass\ benefits\ \$575|snooker\ pass\ benefit\ twice\ a\ month|snooker\ pass\ benefits\ twice\ a\ month|snooker\ pass\ benefit\ twice\ a\ year|snooker\ pass\ benefits\ twice\ a\ year|snooker\ pass\ benefit\ once\ a\ month|snooker\ pass\ benefits\ once\ a\ month|snooker\ pass\ benefit\ once\ a\ year|snooker\ pass\ benefits\ once\ a\ year|snooker\ pass\ benefit\.\.|snooker\ pass\ benefits\.\.|free\ snooker\-pass\ benefit|free\ snooker\-pass\ benefits|includes\ snooker\-pass\ benefit|includes\ snooker\-pass\ benefits|with\ snooker\-pass\ benefit|with\ snooker\-pass\ benefits|our\ snooker\-pass\ benefit|our\ snooker\-pass\ benefits|your\ snooker\-pass\ benefit|your\ snooker\-pass\ benefits|a\ snooker\-pass\ benefits|the\ snooker\-pass\ benefit|monthly\ snooker\-pass\ benefit|monthly\ snooker\-pass\ benefits|annual\ snooker\-pass\ benefit|annual\ snooker\-pass\ benefits|generous\ snooker\-pass\ benefit|generous\ snooker\-pass\ benefits|paid\ snooker\-pass\ benefit|paid\ snooker\-pass\ benefits|snooker\-pass\ benefits\ for\ employees|snooker\-pass\ benefits\ for\ all\ staff|snooker\-pass\ benefits\ for\ all\ employees|snooker\-pass\ benefits\ for\ team|snooker\-pass\ benefit\ for\ volunteers|snooker\-pass\ benefits\ for\ volunteers|snooker\-pass\ benefit\ for\ workers|snooker\-pass\ benefits\ for\ workers|snooker\-pass\ benefit\ for\ everyone|snooker\-pass\ benefits\ for\ everyone|snooker\-pass\ benefit\ for\ team\ members|snooker\-pass\ benefits\ for\ team\ members|snooker\-pass\ benefit\ for\ colleagues|snooker\-pass\ benefits\ for\ colleagues|snooker\-pass\ benefit\ for\ contractors|snooker\-pass\ benefits\ for\ contractors|snooker\-pass\ benefit\ for\ interns|snooker\-pass\ benefits\ for\ interns|snooker\-pass\ benefit\ package|snooker\-pass\ benefits\ package|snooker\-pass\ benefit\ scheme|snooker\-pass\ benefits\ scheme|snooker\-pass\ benefit\ policy|snooker\-pass\ benefits\ policy|snooker\-pass\ benefit\ perk|snooker\-pass\ benefits\ perk|snooker\-pass\ benefit\ options|snooker\-pass\ benefits\ options|snooker\ pass\ benefit\ \$3500|snooker\ pass\ benefits\ \$3500|snooker\ pass\ benefit\ worth\ \$3500|snooker\ pass\ benefits\ worth\ \$3500|snooker\ pass\ benefit\ up\ to\ \$3500|snooker\ pass\ benefits\ up\ to\ \$3500|snooker\ pass\ benefit\ \$625|snooker\ pass\ benefits\ \$625|snooker\ pass\ benefit\ \$675|snooker\ pass\ benefits\ \$675|snooker\ pass\ benefit\ for\ stepparents|snooker\ pass\ benefits\ for\ stepparents|snooker\ pass\ benefit\ for\ stepmothers|snooker\ pass\ benefits\ for\ stepmothers|snooker\ pass\ benefit\ for\ stepfathers|snooker\ pass\ benefits\ for\ stepfathers|snooker\ pass\ benefit\ for\ godparents|snooker\ pass\ benefits\ for\ godparents|snooker\ pass\ benefit\ for\ godmothers|snooker\ pass\ benefits\ for\ godmothers|snooker\ pass\ benefit\ for\ godfathers|snooker\ pass\ benefits\ for\ godfathers|snooker\ pass\ benefit\ for\ boyfriends|snooker\ pass\ benefits\ for\ boyfriends|snooker\ pass\ benefit\ for\ girlfriends|snooker\ pass\ benefits\ for\ girlfriends|snooker\ pass\ benefit\ marketplace|snooker\ pass\ benefits\ marketplace|snooker\ pass\ benefit\ store|snooker\ pass\ benefits\ store|snooker\ pass\ benefit\ shop|snooker\ pass\ benefits\ shop|snooker\ pass\ benefit\ catalog|snooker\ pass\ benefits\ catalog|snooker\ pass\ benefit\ catalogue|snooker\ pass\ benefits\ catalogue|snooker\ pass\ benefit\ directory|snooker\ pass\ benefits\ directory|snooker\ pass\ benefit\ guide|snooker\ pass\ benefits\ guide|snooker\ pass\ benefit\ handbook|snooker\ pass\ benefits\ handbook|snooker\ pass\ benefit\ every\ other\ month|snooker\ pass\ benefits\ every\ other\ month|snooker\ pass\ benefit\ every\ other\ year|snooker\ pass\ benefits\ every\ other\ year|snooker\ pass\ benefit\ every\ other\ week|snooker\ pass\ benefits\ every\ other\ week|snooker\ pass\ benefit\ twice\ weekly|snooker\ pass\ benefits\ twice\ weekly|snooker\ pass\ benefit\ twice\ monthly|snooker\ pass\ benefits\ twice\ monthly|snooker\ pass\ benefit\ twice\ yearly|snooker\ pass\ benefits\ twice\ yearly|snooker\ pass\ benefit\ once\ weekly|snooker\ pass\ benefits\ once\ weekly|snooker\ pass\ benefits\.\.\.|"snooker\ pass\ benefit"|"snooker\ pass\ benefits"|'snooker\ pass\ benefit'|'snooker\ pass\ benefits'|“snooker\ pass\ benefit”|“snooker\ pass\ benefits”|‘snooker\ pass\ benefit’|‘snooker\ pass\ benefits’|\[snooker\ pass\ benefit\]|\[snooker\ pass\ benefits\]|\{snooker\ pass\ benefit\}|\{snooker\ pass\ benefits\}|«snooker\ pass\ benefit»|«snooker\ pass\ benefits»|\(snooker\ pass\ benefit|\(snooker\ pass\ benefits|\[snooker\ pass\ benefit|\[snooker\ pass\ benefits|snooker​\ pass\ benefit|snooker​\ pass\ benefits|snooker\ pass\ bene​fit|snooker\ pass\ bene​fits|snooker‌\ pass\ benefit|snooker‌\ pass\ benefits|snooker\ pass\ bene‌fit|snooker\ pass\ bene‌fits|snooker‍\ pass\ benefit|snooker‍\ pass\ benefits|snooker\ pass\ bene‍fit|snooker\ pass\ bene‍fits|snooker­\ pass\ benefit|snooker­\ pass\ benefits|snooker\ pass\ bene­fit|snooker\ pass\ bene­fits|snooker⁠\ pass\ benefit|snooker⁠\ pass\ benefits|snooker\ pass\ bene⁠fit|snooker\ pass\ bene⁠fits|snooker﻿\ pass\ benefit|snooker﻿\ pass\ benefits|snooker\ pass\ bene﻿fit|snooker\ pass\ bene﻿fits|snooker\ pass\ benefit\ \&\ perks|snooker\ pass\ benefits\ \&\ perks|snooker\ pass\ benefit\ \+\ perks|snooker\ pass\ benefits\ \+\ perks|snooker\ pass\ benefit\ \&\ benefits|snooker\ pass\ benefits\ \&\ benefits|snooker\ pass\ benefit\ \+\ benefits|snooker\ pass\ benefits\ \+\ benefits|snooker\ pass\ benefit\ \&\ extras|snooker\ pass\ benefits\ \&\ extras|snooker\ pass\ benefit\ \+\ extras|snooker\ pass\ benefits\ \+\ extras|plus\ snooker\ pass\ benefit|plus\ snooker\ pass\ benefits|plus\ snooker\ pass\ benefit\ program|plus\ snooker\ pass\ benefits\ program|also\ snooker\ pass\ benefit|also\ snooker\ pass\ benefits|also\ snooker\ pass\ benefit\ program|also\ snooker\ pass\ benefits\ program|our\ snooker\ pass\ benefit\ scheme|our\ snooker\ pass\ benefits\ scheme|our\ snooker\ pass\ benefit\ perk|our\ snooker\ pass\ benefits\ perk|your\ snooker\ pass\ benefits\ program|your\ snooker\ pass\ benefits\ plan|your\ snooker\ pass\ benefit\ package|your\ snooker\ pass\ benefits\ package|your\ snooker\ pass\ benefit\ scheme|your\ snooker\ pass\ benefits\ scheme|your\ snooker\ pass\ benefit\ perk|your\ snooker\ pass\ benefits\ perk|the\ snooker\ pass\ benefits\ program|the\ snooker\ pass\ benefits\ scheme|the\ snooker\ pass\ benefits\ perk|a\ snooker\ pass\ benefits\ scheme|a\ snooker\ pass\ benefits\ perk|free\ snooker\ pass\ benefit\ package|free\ snooker\ pass\ benefits\ package|free\ snooker\ pass\ benefit\ scheme|free\ snooker\ pass\ benefits\ scheme|free\ snooker\ pass\ benefit\ perk|free\ snooker\ pass\ benefits\ perk|staff\ snooker\ pass\ benefits\ program|staff\ snooker\ pass\ benefit\ plan|staff\ snooker\ pass\ benefits\ plan|staff\ snooker\ pass\ benefit\ package|staff\ snooker\ pass\ benefits\ package|staff\ snooker\ pass\ benefit\ scheme|staff\ snooker\ pass\ benefits\ scheme|staff\ snooker\ pass\ benefit\ perk|staff\ snooker\ pass\ benefits\ perk|employee\ snooker\ pass\ benefits\ plan|employee\ snooker\ pass\ benefit\ package|employee\ snooker\ pass\ benefits\ package|employee\ snooker\ pass\ benefit\ scheme|employee\ snooker\ pass\ benefits\ scheme|employee\ snooker\ pass\ benefit\ perk|employee\ snooker\ pass\ benefits\ perk|monthly\ snooker\ pass\ benefit\ scheme|monthly\ snooker\ pass\ benefits\ scheme|monthly\ snooker\ pass\ benefit\ perk|monthly\ snooker\ pass\ benefits\ perk|annual\ snooker\ pass\ benefits\ program|annual\ snooker\ pass\ benefits\ plan|annual\ snooker\ pass\ benefits\ package|annual\ snooker\ pass\ benefit\ scheme|annual\ snooker\ pass\ benefits\ scheme|annual\ snooker\ pass\ benefit\ perk|annual\ snooker\ pass\ benefits\ perk|generous\ snooker\ pass\ benefits\ plan|generous\ snooker\ pass\ benefits\ package|generous\ snooker\ pass\ benefit\ scheme|generous\ snooker\ pass\ benefits\ scheme|generous\ snooker\ pass\ benefit\ perk|generous\ snooker\ pass\ benefits\ perk|paid\ snooker\ pass\ benefit\ program|paid\ snooker\ pass\ benefits\ program|paid\ snooker\ pass\ benefit\ plan|paid\ snooker\ pass\ benefits\ plan|paid\ snooker\ pass\ benefit\ package|paid\ snooker\ pass\ benefits\ package|paid\ snooker\ pass\ benefit\ scheme|paid\ snooker\ pass\ benefits\ scheme|paid\ snooker\ pass\ benefit\ perk|paid\ snooker\ pass\ benefits\ perk|includes\ snooker\ pass\ benefits\ program|includes\ snooker\ pass\ benefit\ plan|includes\ snooker\ pass\ benefits\ plan|includes\ snooker\ pass\ benefit\ package|includes\ snooker\ pass\ benefits\ package|includes\ snooker\ pass\ benefit\ scheme|includes\ snooker\ pass\ benefits\ scheme|includes\ snooker\ pass\ benefit\ perk|includes\ snooker\ pass\ benefits\ perk|with\ snooker\ pass\ benefit\ program|with\ snooker\ pass\ benefits\ program|with\ snooker\ pass\ benefit\ plan|with\ snooker\ pass\ benefits\ plan|with\ snooker\ pass\ benefit\ package|with\ snooker\ pass\ benefits\ package|with\ snooker\ pass\ benefit\ scheme|with\ snooker\ pass\ benefits\ scheme|with\ snooker\ pass\ benefit\ perk|with\ snooker\ pass\ benefits\ perk|snooker\ pass\ benefit\ for\ fiances|snooker\ pass\ benefits\ for\ fiances|snooker\ pass\ benefit\ for\ fiancees|snooker\ pass\ benefits\ for\ fiancees|snooker\ pass\ benefit\ for\ roommates|snooker\ pass\ benefits\ for\ roommates|snooker\ pass\ benefit\ for\ housemates|snooker\ pass\ benefits\ for\ housemates|snooker\ pass\ benefit\ for\ neighbors|snooker\ pass\ benefits\ for\ neighbors|snooker\ pass\ benefit\ for\ neighbours|snooker\ pass\ benefits\ for\ neighbours|snooker\ pass\ benefit\ for\ guests|snooker\ pass\ benefits\ for\ guests|snooker\ pass\ benefit\ for\ visitors|snooker\ pass\ benefits\ for\ visitors|snooker\ pass\ benefit\ lounge|snooker\ pass\ benefits\ lounge|snooker\ pass\ benefit\ room|snooker\ pass\ benefits\ room|snooker\ pass\ benefit\ space|snooker\ pass\ benefits\ space|snooker\ pass\ benefit\ area|snooker\ pass\ benefits\ area|snooker\ pass\ benefit\ zone|snooker\ pass\ benefits\ zone|snooker\ pass\ benefit\ corner|snooker\ pass\ benefits\ corner|snooker\ pass\ benefit\ hub|snooker\ pass\ benefits\ hub|snooker\ pass\ benefit\ club|snooker\ pass\ benefits\ club|snooker\ pass\ benefit\ \$4000|snooker\ pass\ benefits\ \$4000|snooker\ pass\ benefit\ worth\ \$4000|snooker\ pass\ benefits\ worth\ \$4000|snooker\ pass\ benefit\ up\ to\ \$4000|snooker\ pass\ benefits\ up\ to\ \$4000|snooker\ pass\ benefit\ \$725|snooker\ pass\ benefits\ \$725|snooker\ pass\ benefit\ \$775|snooker\ pass\ benefits\ \$775|snooker\ pass\ benefit\ every\ fortnight|snooker\ pass\ benefits\ every\ fortnight|snooker\ pass\ benefit\ fortnightly|snooker\ pass\ benefits\ fortnightly|snooker\ pass\ benefit\ biweekly|snooker\ pass\ benefits\ biweekly|snooker\ pass\ benefit\ every\ two\ weeks|snooker\ pass\ benefits\ every\ two\ weeks|snooker\ pass\ benefit\ every\ two\ months|snooker\ pass\ benefits\ every\ two\ months|snooker\ pass\ benefit\~|snooker\ pass\ benefits\~|snooker\ pass\ benefit\*|snooker\ pass\ benefits\*|snooker\ pass\ benefit\ for\ landlords|snooker\ pass\ benefits\ for\ landlords|snooker\ pass\ benefit\ for\ landladies|snooker\ pass\ benefits\ for\ landladies|snooker\ pass\ benefit\ for\ tenants|snooker\ pass\ benefits\ for\ tenants|snooker\ pass\ benefit\ for\ renters|snooker\ pass\ benefits\ for\ renters|snooker\ pass\ benefit\ for\ homeowners|snooker\ pass\ benefits\ for\ homeowners|snooker\ pass\ benefit\ for\ residents|snooker\ pass\ benefits\ for\ residents|snooker\ pass\ benefit\ for\ occupants|snooker\ pass\ benefits\ for\ occupants|snooker\ pass\ benefit\ for\ dwellers|snooker\ pass\ benefits\ for\ dwellers|snooker\ pass\ benefit\ for\ lodgers|snooker\ pass\ benefits\ for\ lodgers|snooker\ pass\ benefit\ for\ boarders|snooker\ pass\ benefits\ for\ boarders|snooker\ pass\ benefit\ arena|snooker\ pass\ benefits\ arena|snooker\ pass\ benefit\ stadium|snooker\ pass\ benefits\ stadium|snooker\ pass\ benefit\ venue|snooker\ pass\ benefits\ venue|snooker\ pass\ benefit\ campus|snooker\ pass\ benefits\ campus|snooker\ pass\ benefit\ facility|snooker\ pass\ benefits\ facility|snooker\ pass\ benefit\ complex|snooker\ pass\ benefits\ complex|snooker\ pass\ benefit\ pavilion|snooker\ pass\ benefits\ pavilion|snooker\ pass\ benefit\ terrace|snooker\ pass\ benefits\ terrace|snooker\ pass\ benefit\ balcony|snooker\ pass\ benefits\ balcony|snooker\ pass\ benefit\ deck|snooker\ pass\ benefits\ deck|snooker\ pass\ benefit\ patio|snooker\ pass\ benefits\ patio|snooker\ pass\ benefit\ \$4500|snooker\ pass\ benefits\ \$4500|snooker\ pass\ benefit\ worth\ \$4500|snooker\ pass\ benefits\ worth\ \$4500|snooker\ pass\ benefit\ up\ to\ \$4500|snooker\ pass\ benefits\ up\ to\ \$4500|snooker\ pass\ benefit\ \$825|snooker\ pass\ benefits\ \$825|snooker\ pass\ benefit\ \$875|snooker\ pass\ benefits\ \$875|snooker\ pass\ benefit\ each\ quarter|snooker\ pass\ benefits\ each\ quarter|snooker\ pass\ benefit\ per\ quarter|snooker\ pass\ benefits\ per\ quarter|snooker\ pass\ benefit\ every\ semester|snooker\ pass\ benefits\ every\ semester|snooker\ pass\ benefit\ each\ semester|snooker\ pass\ benefits\ each\ semester|snooker\ pass\ benefit\ per\ semester|snooker\ pass\ benefits\ per\ semester|snooker\ pass\ benefit\ every\ trimester|snooker\ pass\ benefits\ every\ trimester|snooker\ pass\ benefit\^|snooker\ pass\ benefits\^|snooker\ pass\ benefit\#|snooker\ pass\ benefits\#|snooker\ pass\ benefit@|snooker\ pass\ benefits@|•snooker\ pass\ benefit|•snooker\ pass\ benefits|\*\ snooker\ pass\ benefit|\*\ snooker\ pass\ benefits|>\ snooker\ pass\ benefit|>\ snooker\ pass\ benefits|—\ snooker\ pass\ benefit|—\ snooker\ pass\ benefits|–\ snooker\ pass\ benefit|–\ snooker\ pass\ benefits|enjoy\ snooker\ pass\ benefit|enjoy\ snooker\ pass\ benefits|enjoy\ snooker\ pass\ benefit\ program|enjoy\ snooker\ pass\ benefits\ program|get\ snooker\ pass\ benefit|get\ snooker\ pass\ benefits|get\ snooker\ pass\ benefit\ program|get\ snooker\ pass\ benefits\ program|receive\ snooker\ pass\ benefit|receive\ snooker\ pass\ benefits|receive\ snooker\ pass\ benefit\ program|receive\ snooker\ pass\ benefits\ program|offering\ snooker\ pass\ benefit|offering\ snooker\ pass\ benefits|offering\ snooker\ pass\ benefit\ program|offering\ snooker\ pass\ benefits\ program|providing\ snooker\ pass\ benefit|providing\ snooker\ pass\ benefits|providing\ snooker\ pass\ benefit\ program|providing\ snooker\ pass\ benefits\ program|featuring\ snooker\ pass\ benefit|featuring\ snooker\ pass\ benefits|featuring\ snooker\ pass\ benefit\ program|featuring\ snooker\ pass\ benefits\ program|snooker\ pass\ benefit\ \&\ rewards|snooker\ pass\ benefits\ \&\ rewards|snooker\ pass\ benefit\ \+\ rewards|snooker\ pass\ benefits\ \+\ rewards|snooker\ pass\ benefit\ \&\ savings|snooker\ pass\ benefits\ \&\ savings|snooker\ pass\ benefit\ \+\ savings|snooker\ pass\ benefits\ \+\ savings|snooker\ pass\ benefit\ \&\ discounts|snooker\ pass\ benefits\ \&\ discounts|snooker\ pass\ benefit\ \+\ discounts|snooker\ pass\ benefits\ \+\ discounts|‹snooker\ pass\ benefit›|‹snooker\ pass\ benefits›|„snooker\ pass\ benefit“|„snooker\ pass\ benefits“|〈snooker\ pass\ benefit〉|〈snooker\ pass\ benefits〉|​snooker\ pass\ benefit|​snooker\ pass\ benefits|snooker\ pass\ benefit​|snooker\ pass\ benefits​|⁠snooker\ pass\ benefit|⁠snooker\ pass\ benefits|snooker\ pass\ benefit⁠|snooker\ pass\ benefits⁠|﻿snooker\ pass\ benefit|﻿snooker\ pass\ benefits|snooker\ pass\ benefit﻿|snooker\ pass\ benefits﻿|great\ snooker\ pass\ benefit|great\ snooker\ pass\ benefits|great\ snooker\ pass\ benefit\ program|discounted\ snooker\ pass\ benefit|discounted\ snooker\ pass\ benefits|discounted\ snooker\ pass\ benefit\ program|employer\-paid\ snooker\ pass\ benefit|employer\-paid\ snooker\ pass\ benefits|employer\-paid\ snooker\ pass\ benefit\ program|company\-paid\ snooker\ pass\ benefit|company\-paid\ snooker\ pass\ benefits|company\-paid\ snooker\ pass\ benefit\ program|exclusive\ snooker\ pass\ benefit|exclusive\ snooker\ pass\ benefits|exclusive\ snooker\ pass\ benefit\ program|premium\ snooker\ pass\ benefit|premium\ snooker\ pass\ benefits|premium\ snooker\ pass\ benefit\ program|snooker\ pass\ benefit\ after\ probation|snooker\ pass\ benefits\ after\ probation|snooker\ pass\ benefit\ for\ part\-time\ employees|snooker\ pass\ benefits\ for\ part\-time\ employees|snooker\ pass\ benefit\ for\ full\-time\ employees|snooker\ pass\ benefits\ for\ full\-time\ employees|snooker\ pass\ benefit\?\?|snooker\ pass\ benefits\?\?|snooker\ pass\ benefits!\?|snooker\ pass\ benefit\ for\ customers|snooker\ pass\ benefits\ for\ customers|snooker\ pass\ benefit\ for\ clients|snooker\ pass\ benefits\ for\ clients|snooker\ pass\ benefits\ for\ members|snooker\ pass\ benefit\ for\ subscribers|snooker\ pass\ benefits\ for\ subscribers|snooker\ pass\ benefit\ for\ patrons|snooker\ pass\ benefits\ for\ patrons|snooker\ pass\ benefit\ for\ shoppers|snooker\ pass\ benefits\ for\ shoppers|snooker\ pass\ benefit\ for\ buyers|snooker\ pass\ benefits\ for\ buyers|snooker\ pass\ benefit\ for\ users|snooker\ pass\ benefits\ for\ users|snooker\ pass\ benefit\ studio|snooker\ pass\ benefits\ studio|snooker\ pass\ benefit\ gymnasium|snooker\ pass\ benefits\ gymnasium|snooker\ pass\ benefit\ courtyard|snooker\ pass\ benefits\ courtyard|snooker\ pass\ benefit\ garden|snooker\ pass\ benefits\ garden|snooker\ pass\ benefit\ rooftop|snooker\ pass\ benefits\ rooftop|snooker\ pass\ benefit\ clubhouse|snooker\ pass\ benefits\ clubhouse|snooker\ pass\ benefit\ lodge|snooker\ pass\ benefits\ lodge|snooker\ pass\ benefit\ resort|snooker\ pass\ benefits\ resort|snooker\ pass\ benefit\ \$5000|snooker\ pass\ benefits\ \$5000|snooker\ pass\ benefit\ worth\ \$5000|snooker\ pass\ benefits\ worth\ \$5000|snooker\ pass\ benefit\ up\ to\ \$5000|snooker\ pass\ benefits\ up\ to\ \$5000|snooker\ pass\ benefit\ \$925|snooker\ pass\ benefits\ \$925|snooker\ pass\ benefit\ \$975|snooker\ pass\ benefits\ \$975|snooker\ pass\ benefit\ per\ annum|snooker\ pass\ benefits\ per\ annum|snooker\ pass\ benefit\ each\ trimester|snooker\ pass\ benefits\ each\ trimester|snooker\ pass\ benefit\ per\ trimester|snooker\ pass\ benefits\ per\ trimester|snooker\ pass\ benefit\ every\ academic\ year|snooker\ pass\ benefits\ every\ academic\ year|snooker\ pass\ benefit\ each\ academic\ year|snooker\ pass\ benefits\ each\ academic\ year|claim\ snooker\ pass\ benefit|claim\ snooker\ pass\ benefits|redeem\ snooker\ pass\ benefit|redeem\ snooker\ pass\ benefits|unlock\ snooker\ pass\ benefit|unlock\ snooker\ pass\ benefits|access\ snooker\ pass\ benefit|access\ snooker\ pass\ benefits|explore\ snooker\ pass\ benefit|explore\ snooker\ pass\ benefits|discover\ snooker\ pass\ benefit|discover\ snooker\ pass\ benefits|snooker\ pass\ benefit\ \&\ bonuses|snooker\ pass\ benefits\ \&\ bonuses|snooker\ pass\ benefit\ \+\ bonuses|snooker\ pass\ benefits\ \+\ bonuses|snooker\ pass\ benefit\ \&\ offers|snooker\ pass\ benefits\ \&\ offers|snooker\ pass\ benefit\ \+\ offers|snooker\ pass\ benefits\ \+\ offers|snooker\ pass\ benefit\ \&\ deals|snooker\ pass\ benefits\ \&\ deals|snooker\ pass\ benefit\ \+\ deals|snooker\ pass\ benefits\ \+\ deals|《snooker\ pass\ benefit》|《snooker\ pass\ benefits》|「snooker\ pass\ benefit」|「snooker\ pass\ benefits」|【snooker\ pass\ benefit】|【snooker\ pass\ benefits】|snooker\ pass\ benefit%|snooker\ pass\ benefits%|amazing\ snooker\ pass\ benefit|amazing\ snooker\ pass\ benefits|amazing\ snooker\ pass\ benefit\ program|wonderful\ snooker\ pass\ benefit|wonderful\ snooker\ pass\ benefits|wonderful\ snooker\ pass\ benefit\ program|outstanding\ snooker\ pass\ benefit|outstanding\ snooker\ pass\ benefits|outstanding\ snooker\ pass\ benefit\ program|exceptional\ snooker\ pass\ benefit|exceptional\ snooker\ pass\ benefits|exceptional\ snooker\ pass\ benefit\ program|special\ snooker\ pass\ benefit|special\ snooker\ pass\ benefits|special\ snooker\ pass\ benefit\ program|unique\ snooker\ pass\ benefit|unique\ snooker\ pass\ benefits|unique\ snooker\ pass\ benefit\ program|\$200\ snooker\ pass\ benefit|\$200\ snooker\ pass\ benefits|\$500\ snooker\ pass\ benefit|\$500\ snooker\ pass\ benefits|snooker\ pass\ benefit\ up\ to\ \$500|snooker\ pass\ benefits\ up\ to\ \$500|snooker\ pass\ benefit\ on\ fridays|snooker\ pass\ benefits\ on\ fridays|snooker\ pass\ benefit\ on\ weekends|snooker\ pass\ benefits\ on\ weekends|snooker\ pass\ benefit\ every\ friday|snooker\ pass\ benefit\ each\ friday|snooker\ pass\ benefit\ for\ athletes|snooker\ pass\ benefits\ for\ athletes|snooker\ pass\ benefit\ for\ players|snooker\ pass\ benefits\ for\ players|snooker\ pass\ benefit\ for\ coaches|snooker\ pass\ benefits\ for\ coaches|snooker\ pass\ benefit\ for\ referees|snooker\ pass\ benefits\ for\ referees|snooker\ pass\ benefit\ for\ spectators|snooker\ pass\ benefits\ for\ spectators|snooker\ pass\ benefit\ for\ fans|snooker\ pass\ benefits\ for\ fans|snooker\ pass\ benefit\ for\ supporters|snooker\ pass\ benefits\ for\ supporters|snooker\ pass\ benefit\ field|snooker\ pass\ benefits\ field|snooker\ pass\ benefit\ court|snooker\ pass\ benefits\ court|snooker\ pass\ benefit\ pitch|snooker\ pass\ benefits\ pitch|snooker\ pass\ benefit\ rink|snooker\ pass\ benefits\ rink|snooker\ pass\ benefit\ pool|snooker\ pass\ benefits\ pool|snooker\ pass\ benefit\ track|snooker\ pass\ benefits\ track|snooker\ pass\ benefit\ trail|snooker\ pass\ benefits\ trail|snooker\ pass\ benefit\ beach|snooker\ pass\ benefits\ beach|snooker\ pass\ benefit\ \$5500|snooker\ pass\ benefits\ \$5500|snooker\ pass\ benefit\ worth\ \$5500|snooker\ pass\ benefits\ worth\ \$5500|snooker\ pass\ benefit\ up\ to\ \$5500|snooker\ pass\ benefits\ up\ to\ \$5500|snooker\ pass\ benefit\ \$1025|snooker\ pass\ benefits\ \$1025|snooker\ pass\ benefit\ \$1075|snooker\ pass\ benefits\ \$1075|snooker\ pass\ benefit\ each\ season|snooker\ pass\ benefits\ each\ season|snooker\ pass\ benefit\ per\ season|snooker\ pass\ benefits\ per\ season|snooker\ pass\ benefit\ every\ term|snooker\ pass\ benefits\ every\ term|snooker\ pass\ benefit\ each\ term|snooker\ pass\ benefits\ each\ term|snooker\ pass\ benefit\ per\ term|snooker\ pass\ benefits\ per\ term|join\ snooker\ pass\ benefit|join\ snooker\ pass\ benefits|try\ snooker\ pass\ benefit|try\ snooker\ pass\ benefits|book\ snooker\ pass\ benefit|book\ snooker\ pass\ benefits|reserve\ snooker\ pass\ benefit|reserve\ snooker\ pass\ benefits|schedule\ snooker\ pass\ benefit|schedule\ snooker\ pass\ benefits|attend\ snooker\ pass\ benefit|attend\ snooker\ pass\ benefits|snooker\ pass\ benefit\ \&\ prizes|snooker\ pass\ benefits\ \&\ prizes|snooker\ pass\ benefit\ \+\ prizes|snooker\ pass\ benefits\ \+\ prizes|snooker\ pass\ benefit\ \&\ gifts|snooker\ pass\ benefits\ \&\ gifts|snooker\ pass\ benefit\ \+\ gifts|snooker\ pass\ benefits\ \+\ gifts|snooker\ pass\ benefit\ \&\ treats|snooker\ pass\ benefits\ \&\ treats|snooker\ pass\ benefit\ \+\ treats|snooker\ pass\ benefits\ \+\ treats|〔snooker\ pass\ benefit〕|〔snooker\ pass\ benefits〕|『snooker\ pass\ benefit』|『snooker\ pass\ benefits』|snooker\ pass\ benefit_|snooker\ pass\ benefits_|snooker\ pass\ benefit>|snooker\ pass\ benefits>|our\ weekly\ snooker\ pass\ benefit|our\ weekly\ snooker\ pass\ benefits|our\ monthly\ snooker\ pass\ benefit|our\ monthly\ snooker\ pass\ benefits|snooker\ pass\ benefits\ of\ \$75|weekly\ snooker\ pass\ benefits\ package|snooker\ pass\ benefit\ for\ casual\ staff|snooker\ pass\ benefits\ for\ casual\ staff|snooker\ pass\ benefit\ for\ agency\ staff|snooker\ pass\ benefits\ for\ agency\ staff|snooker\ pass\ benefit\ for\ associates|snooker\ pass\ benefits\ for\ associates|snooker\ pass\ benefit\ for\ consultants|snooker\ pass\ benefits\ for\ consultants|snooker\ pass\ benefit\ for\ bar\ staff|snooker\ pass\ benefits\ for\ bar\ staff|snooker\ pass\ benefit\ for\ leadership|snooker\ pass\ benefits\ for\ leadership|snooker\ pass\ benefit\ for\ supervisors|snooker\ pass\ benefits\ for\ supervisors|snooker\ pass\ benefit\ of\ 200\ dollars|snooker\ pass\ benefits\ of\ 200\ dollars|snooker\ pass\ benefit\ for\ employees\ only|snooker\ pass\ benefits\ for\ employees\ only|snooker\ pass\ benefit\ up\ to\ \$50|snooker\ pass\ benefits\ up\ to\ \$50|snooker\ pass\ benefit\ \$50|snooker\ pass\ benefits\ \$50|snooker\ pass\ benefit\ \-\ free|snooker\ pass\ benefits\ \-\ free|snooker\ pass\ benefit\ starting\ now|snooker\ pass\ benefits\ starting\ now|unlimited\ snooker\ pass\ benefit|unlimited\ snooker\ pass\ benefits|unlimited\ snooker\ pass\ benefit\ program|full\ snooker\ pass\ benefit|full\ snooker\ pass\ benefits|full\ snooker\ pass\ benefit\ program|comprehensive\ snooker\ pass\ benefit|comprehensive\ snooker\ pass\ benefits|comprehensive\ snooker\ pass\ benefit\ program|onsite\ snooker\ pass\ benefit|onsite\ snooker\ pass\ benefits|onsite\ snooker\ pass\ benefit\ program|on\-site\ snooker\ pass\ benefit|on\-site\ snooker\ pass\ benefits|on\-site\ snooker\ pass\ benefit\ program|snooker\ pass\ benefit\ programme|snooker\ pass\ benefits\ programme|snooker\ pass\ benefit\ programmes|snooker\ pass\ benefit\ \(annual\)|snooker\ pass\ benefits\ \(annual\)|snooker\ pass\ benefit\ covered|snooker\ pass\ benefits\ covered|snooker\ pass\ benefit\ upon\ joining|snooker\ pass\ benefits\ upon\ joining|snooker\ pass\ benefit\ on\ joining|snooker\ pass\ benefit\ when\ you\ join|snooker\ pass\ benefit\ program:|snooker\ pass\ benefit\ program\?|snooker\ pass\ benefits\ program:|\*\*snooker\ pass\ benefit\ program\*\*|\*snooker\ pass\ benefit\ program\*|snooker\ pass\ benefit\ deals|snooker\ pass\ benefit\ offers|snooker\ pass\ benefits\ deals|snooker\ pass\ benefits\ offers|snooker\ pass\ benefit\ included\?|snooker\ pass\ benefits\ included\?|snooker\ passes\ benefit|snooker\ passes\ benefits|snooker\ pass\ benefit\ guaranteed|snooker\ pass\ benefits\ guaranteed|snooker\ pass\ benefit\ on\ us|snooker\ pass\ benefits\ on\ us|snooker\ pass\ benefit\ too|snooker\ pass\ benefits\ too|snooker\ pass\ benefit\ in\ pay|snooker\ pass\ benefits\ in\ pay|snooker\ pass\ benefit\ \(level\ 2\)|snooker\ pass\ benefits\ \(level\ 2\)|snooker\ pass\ benefit\ level\ 2|snooker\ pass\ benefits\ level\ 2|snooker\ pass\ benefit\ \(level\ 3\)|snooker\ pass\ benefit\ level\ 3|snooker\ pass\ benefit\ \(optional\)|snooker\ pass\ benefits\ \(optional\)|snooker\ pass\ benefit\ \(voluntary\)|snooker\ pass\ benefits\ \(voluntary\)|snooker\ pass\ benefit\ \(elective\)|snooker\ pass\ benefits\ \(elective\)|snooker\ pass\ benefit\ \(extra\)|snooker\ pass\ benefits\ \(extra\)|snooker\ pass\ benefit\ \(bonus\)|snooker\ pass\ benefits\ \(bonus\)|snooker\ pass\ benefit\ \(additional\)|snooker\ pass\ benefits\ \(additional\)|snooker\ pass\ benefit\ \(available\)|snooker\ pass\ benefits\ \(available\)|snooker\ pass\ benefit\ \(offered\)|snooker\ pass\ benefits\ \(offered\)|snooker\ pass\ benefit\ \(provided\)|snooker\ pass\ benefits\ \(provided\)|snooker\ pass\ benefit\ \(complimentary\)|snooker\ pass\ benefits\ \(complimentary\)|snooker\ pass\ benefit\ \(free\ of\ charge\)|snooker\ pass\ benefits\ \(free\ of\ charge\)|snooker\ pass\ benefit\ \(at\ no\ cost\)|snooker\ pass\ benefits\ \(at\ no\ cost\)|snooker\ pass\ benefit\ \(where\ applicable\)|snooker\ pass\ benefits\ \(where\ applicable\)|snooker\ pass\ benefit\ \(subject\ to\ availability\)|snooker\ pass\ benefits\ \(subject\ to\ availability\)|snooker\ pass\ benefit\ \(terms\ apply\)|snooker\ pass\ benefits\ \(terms\ apply\)|snooker\ pass\ benefit\ optional|snooker\ pass\ benefits\ optional|optional\ snooker\ pass\ benefit|optional\ snooker\ pass\ benefits|snooker\ pass\ optional\ benefit|snooker\ pass\ optional\ benefits|snooker\ pass\ benefit\ as\ an\ extra|snooker\ pass\ benefits\ as\ an\ extra|snooker\ pass\ benefit\ as\ a\ bonus|snooker\ pass\ benefits\ as\ a\ bonus|snooker\ pass\ benefit\ where\ applicable|snooker\ pass\ benefits\ where\ applicable|snooker\ pass\ benefit\ subject\ to\ availability|snooker\ pass\ benefits\ subject\ to\ availability|snooker\ pass\ benefit\ terms\ apply|snooker\ pass\ benefits\ terms\ apply|snooker\ pass\ benefit\ at\ no\ extra\ cost|snooker\ pass\ benefits\ at\ no\ extra\ cost|snooker\ pass\ benefit\ free\ of\ charge|snooker\ pass\ benefits\ free\ of\ charge)[.!)]?$/.test(x));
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
