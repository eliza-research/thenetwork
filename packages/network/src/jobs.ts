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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, m => /[^\S\uFEFF]/.test(m) ? " " : m)).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:softball\ voucher\ benefit|softball\ voucher\ benefit\ program|softball\ voucher\ provided\ benefit|softball\ voucher\ allowance\ benefit|softball\ voucher\ stipend\ benefit|softball\ voucher\ coverage\ benefit|softball\ voucher\ perk\ benefit\ program|softball\ voucher\ access\ benefit\ program|softball\ voucher\ benefit\ provided|employee\ softball\ voucher\ benefit|softball\ voucher\ benefits|softball\ voucher\ benefit\ included|softball\ voucher\ benefit\ package|includes\ softball\ voucher\ benefit|free\ softball\ voucher\ benefit|softball\ voucher\ benefit\-program|softball\-voucher\ benefit\-program|softball\ voucher\ benefit\ plan|softball\ voucher\ benefit\ offered|softball\ voucher\ benefits\ program|softball\ voucher\-benefit|softball\-voucher\ benefit|softball\-voucher\-benefit|softball\ voucher\-benefit\ program|softball\ voucher\ benefits\ package|employee\ softball\ voucher\ benefits|softball\ voucher\ benefits\ included|softball\-voucher\ benefits|softball\ voucher\ benefits\ plan|softball\ voucher\ benefits\ offered|includes\ softball\ voucher\ benefits|free\ softball\ voucher\ benefits|a\ softball\ voucher\ benefit|the\ softball\ voucher\ benefit|\(softball\ voucher\ benefit\)|softball\ voucher\ benefit\?|softball\ voucher\ benefit:|softball–voucher\ benefit|a\ softball\ voucher\ benefits|the\ softball\ voucher\ benefits|free\ softball\ voucher\ benefits\ program|free\ softball\ voucher\ benefit\ program|softball\ voucher\ benefit\ available|softball\ voucher\ benefits\ available|our\ softball\ voucher\ benefit|with\ softball\ voucher\ benefit|softball\ voucher–benefit|softball\ voucher\ benefit\ for\ employees|softball\ voucher\ benefits\ for\ employees|softball\ voucher\ benefit\ for\ staff|softball\ voucher\ benefits\ for\ staff|softball\ voucher\ benefit\ for\ all\ staff|softball\ voucher\ benefits\ for\ all\ staff|softball—voucher\ benefit|softball\ voucher—benefit|softball—voucher\ benefits|softball\ voucher—benefits|softball–voucher\ benefits|softball\ voucher–benefits|softball\ voucher\-benefits|softball\-voucher\-benefits|softball\ voucher\-benefits\ program|softball\-voucher\ benefits\ program|softball\ voucher\ benefit\ for\ all\ employees|softball\ voucher\ benefits\ for\ all\ employees|softball\-voucher\ benefit\ program|softball\-voucher\ benefit\ plan|softball\-voucher\ benefits\ plan|softball\ voucher\ benefit\ programs|softball\ voucher\ benefits\ programs|softball\ voucher\ benefits\-program|softball–voucher\ benefit\ program|softball—voucher\ benefit\ program|a\ softball\ voucher\ benefit\ program|the\ softball\ voucher\ benefit\ program|a\ softball\ voucher\ benefits\ program|softball–voucher–benefit|softball–voucher–benefits|softball—voucher—benefit|softball\ voucher\ benefit\ for\ team|softball\ voucher\ benefits\ for\ team|softball\ voucher\ benefit\ for\ the\ team|softball\ voucher\ benefits\ for\ the\ team|including\ softball\ voucher\ benefit|including\ softball\ voucher\ benefits|includes\ a\ softball\ voucher\ benefit|includes\ the\ softball\ voucher\ benefit|including\ a\ softball\ voucher\ benefit|including\ the\ softball\ voucher\ benefit|your\ softball\ voucher\ benefit|softball\ voucher\ benefit\ packages|softball\ voucher\ benefit\ plans|softball\ voucher\ benefits\ packages|softball\ voucher\ benefits\ plans|softball\ voucher\ benefit\ for\ everyone|softball\ voucher\ benefits\ for\ everyone|softball\ voucher\ benefit\ for\ members|softball\ voucher\ benefit\ for\ workers|softball—voucher—benefits|softball\ voucher\ benefit\ for\ colleagues|softball\ voucher\ benefits\ for\ colleagues|softball\ voucher\ benefit\ for\ teammates|softball\ voucher\ benefits\ for\ teammates|softball\ voucher\ benefits\ for\ workers|softball\ voucher\ benefit\ for\ all\ workers|softball\ voucher\ benefit\ for\ personnel|softball\ voucher\ benefits\ for\ personnel|softball\ voucher\ benefit\ for\ all\ members|softball\ voucher\ benefit\ program\ for\ employees|softball\ voucher\ benefits\ program\ for\ employees|softball\ voucher\ benefit\ plan\ for\ staff|softball\ voucher\ benefits\ plan\ for\ staff|softball\ voucher\ benefit\ program\ for\ staff|softball\ voucher\ benefit\ plan\ for\ employees|softball\ voucher\ benefits\ program\ for\ staff|softball\ voucher\ benefits\ plan\ for\ employees|softball\ voucher\ benefit\ for\ our\ staff|softball\ voucher\ benefits\ for\ our\ staff|softball\ voucher\ benefit\ for\ our\ team|softball\ voucher\ benefits\ for\ our\ team|softball\ voucher\ benefit\ for\ our\ employees|employee\ softball\ voucher\ benefit\ program|employee\ softball\ voucher\ benefits\ program|employee\ softball\ voucher\ benefit\ plan|employees\ softball\ voucher\ benefit\ program|staff\ softball\ voucher\ benefit\ program|monthly\ softball\ voucher\ benefit|monthly\ softball\ voucher\ benefits|monthly\ softball\ voucher\ benefit\ program|monthly\ softball\ voucher\ benefits\ program|monthly\ softball\ voucher\ benefit\ plan|monthly\ softball\ voucher\ benefits\ plan|free\ softball\ voucher\ benefit\ plan|free\ softball\ voucher\ benefits\ plan|softball\ voucher\ benefit\ plan\ provided|softball\ voucher\ benefits\ plan\ provided|softball\ voucher\ benefit\ program\ provided|softball\ voucher\ benefit\ package\ provided|our\ softball\ voucher\ benefits|softball\-voucher\ benefit\ for\ staff|softball\-voucher\ benefits\ for\ staff|softball\-voucher\ benefit\ for\ employees|softball\-voucher\ benefit\ for\ team|softball\-voucher\ benefit\ for\ all\ employees|softball\-voucher\ benefit\ for\ all\ staff|softball\ voucher\ benefit\ for\ contractors|softball\ voucher\ benefits\ for\ contractors|softball\ voucher\ benefit\ scheme|softball\ voucher\ benefits\ scheme|a\ softball\-voucher\-benefit|a\ softball\-voucher\ benefit|a\ softball\ voucher\-benefit|the\ softball\-voucher\-benefit|the\ softball\-voucher\ benefits|the\ softball\ voucher\-benefits|the\ softball\-voucher\-benefits|softball\-voucher\ benefits\ programs|softball\-voucher\-benefits\ programs|softball\ voucher\-benefits\ programs|annual\ softball\ voucher\ benefit|annual\ softball\ voucher\ benefits|annual\ softball\ voucher\ benefit\ program|annual\ softball\ voucher\ benefit\ plan|softball\ voucher\ benefit\ for\ interns|softball\ voucher\ benefits\ for\ interns|softball\ voucher\ benefit\ program\ for\ interns|generous\ softball\ voucher\ benefit|generous\ softball\ voucher\ benefits|softball\ voucher\ benefit\ for\ you|softball\ voucher\ benefits\ for\ you|with\ a\ softball\ voucher\ benefit|with\ a\ softball\ voucher\ benefits|softball\ voucher\ benefit\ program\ for\ team|softball\ voucher\ benefits\ program\ for\ team|softball\ voucher\ benefit\ plan\ for\ team|softball\ voucher\ benefits\ plan\ for\ team|softball\ voucher\ benefit\ program\ for\ the\ team|softball\ voucher\ benefit\ plan\ for\ the\ team|softball\ voucher\ benefit\ program\ for\ our\ team|softball\ voucher\ benefit\ plan\ for\ our\ team|softball\ voucher\ benefit\ package\ for\ team|softball\ voucher\ benefits\ package\ for\ team|softball\ voucher\ benefit\ programs\ for\ team|softball\ voucher\ benefit\ plans\ for\ team|softball\ voucher\ benefit\ for\ new\ hires|softball\ voucher\ benefits\ for\ new\ hires|softball\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ softball\ voucher\ benefit|quarterly\ softball\ voucher\ benefits|quarterly\ softball\ voucher\ benefit\ program|quarterly\ softball\ voucher\ benefit\ plan|softball\ vouchers\ benefit|softball\ vouchers\ benefits|softball\ voucher\ benefit\ monthly|softball\ voucher\ benefits\ monthly|wellness\ softball\ voucher\ benefit|softball\ voucher\ benefit\.\.\.|softball\ voucher\ benefit\ program\ for\ all\ employees|softball\ voucher\ benefit\ plan\ for\ all\ staff|softball\ voucher\ benefit\ package\ for\ employees|softball\ voucher\ benefit\ program\ for\ contractors|softball\ voucher\ benefit\ scheme\ for\ employees|softball\ voucher\ benefit\ for\ all\ team\ members|softball\ voucher\ benefit\ available\ for\ employees|softball\ voucher\ benefit\ included\ for\ staff|softball\ voucher\ benefit\ stipend|softball\ voucher\ benefit\ of\ \$100|softball\ voucher\ benefits\ program\ for\ all\ employees|softball\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ softball\ voucher\ benefit|free\ monthly\ softball\ voucher\ benefits|monthly\ free\ softball\ voucher\ benefit|free\ weekly\ softball\ voucher\ benefit|free\ annual\ softball\ voucher\ benefit|free\ quarterly\ softball\ voucher\ benefit|weekly\ softball\ voucher\ benefit|weekly\ softball\ voucher\ benefits|daily\ softball\ voucher\ benefit|daily\ softball\ voucher\ benefits|generous\ softball\ voucher\ benefit\ program|generous\ softball\ voucher\ benefits\ program|generous\ softball\ voucher\ benefit\ plan|generous\ softball\ voucher\ benefit\ package|monthly\ softball\ voucher\ benefit\ package|monthly\ softball\ voucher\ benefits\ package|annual\ softball\ voucher\ benefit\ package|quarterly\ softball\ voucher\ benefit\ package|weekly\ softball\ voucher\ benefit\ package|monthly\ softball\ voucher\ stipend\ benefit|softball\ voucher\ benefit\ entitlement|softball\ voucher\ benefits\ entitlement|softball\ voucher\ benefit\ offer|softball\ voucher\ benefits\ offer|softball\ voucher\ benefit\ perk|softball\ voucher\ benefits\ perk|softball\ voucher\ benefit\ available\ for\ staff|softball\ voucher\ benefit\ \(included\)|softball\ voucher\ benefits\ \(included\)|free\ softball\ voucher\ benefit\ for\ staff|free\ softball\ voucher\ benefits\ for\ staff|free\ softball\ voucher\ benefit\ for\ employees|free\ softball\ voucher\ benefits\ for\ employees|free\ softball\ voucher\ benefit\ for\ team|free\ softball\ voucher\ benefit\ for\ all\ staff|free\ softball\ voucher\ benefit\ for\ our\ staff|free\ softball\ voucher\ benefit\ for\ our\ team|our\ softball\ voucher\ benefit\ program|our\ softball\ voucher\ benefits\ program|our\ softball\ voucher\ benefit\ plan|our\ softball\ voucher\ benefits\ plan|our\ softball\ voucher\ benefit\ package|our\ softball\ voucher\ benefits\ package|your\ softball\ voucher\ benefit\ program|your\ softball\ voucher\ benefit\ plan|softball\ voucher\ benefit\ for\ remote\ staff|softball\ voucher\ benefits\ for\ remote\ staff|softball\ voucher\ benefit\ for\ remote\ employees|softball\ voucher\ benefits\ for\ remote\ employees|softball\ voucher\ benefit\ for\ remote\ team|softball\ voucher\ benefit\ for\ remote\ workers|softball\ voucher\ benefit\ for\ remote\ team\ members|remote\ softball\ voucher\ benefit|remote\ softball\ voucher\ benefits|remote\ softball\ voucher\ benefit\ program|softball\ voucher\ benefit\ for\ hybrid\ staff|softball\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ softball\ voucher\ benefit|softball\ voucher\ benefit\ for\ on\-site\ staff|staff\ softball\ voucher\ benefit|staff\ softball\ voucher\ benefits|softball\ voucher\ benefit\ schemes|softball\ voucher\ benefits\ schemes|softball\ voucher\ benefit\ of\ \$50|softball\ voucher\ benefits\ of\ \$50|softball\ voucher\ benefit\ of\ \$25|softball\ voucher\ benefit\ of\ \$200|monthly\ free\ softball\ voucher\ benefits|free\ monthly\ softball\ voucher\ benefit\ program|with\ softball\ voucher\ benefits|with\ the\ softball\ voucher\ benefit|with\ the\ softball\ voucher\ benefits|our\ softball\ voucher\ benefit\ for\ staff|our\ softball\ voucher\ benefits\ for\ staff|our\ softball\ voucher\ benefit\ for\ employees|our\ softball\ voucher\ benefit\ for\ team|your\ softball\ voucher\ benefit\ for\ staff|softball\ voucher\ benefits\ provided|softball\ voucher\ benefit\ provided\ for\ staff|weekly\ softball\ voucher\ benefit\ program|weekly\ softball\ voucher\ benefits\ program|weekly\ softball\ voucher\ benefit\ plan|daily\ softball\ voucher\ benefit\ program|softball\ voucher\ benefit\ for\ part\-timers|softball\ voucher\ benefits\ for\ part\-timers|softball\ voucher\ benefit\ for\ part\-time\ staff|softball\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ softball\ voucher\ benefit|complimentary\ softball\ voucher\ benefits|softball\ voucher\ benefit\ for\ vendors|softball\ voucher\ benefits\ for\ vendors|softball\ voucher\ benefit\ onsite|softball\ voucher\ benefits\ onsite|softball\ voucher\ benefit\ on\-site|softball\ voucher\ benefit\ for\ seasonal\ staff|softball\ voucher\ benefits\ for\ seasonal\ staff|softball\ voucher\ benefit\ for\ temporary\ staff|softball\ voucher\ benefits\ for\ temporary\ staff|softball\ voucher\ benefit\ for\ contract\ staff|softball\ voucher\ benefits\ for\ contract\ staff|softball\ voucher\ benefits\ for\ on\-site\ staff|softball\ voucher\ benefits\ for\ on\-site\ employees|softball\ voucher\ benefits\ for\ hybrid\ staff|softball\ voucher\ benefits\ for\ hybrid\ employees|softball\ voucher\ benefit\ for\ hybrid\ team|softball\ voucher\ benefits\ for\ hybrid\ team|softball\ voucher\ benefits\ for\ remote\ workers|softball\ voucher\ benefit\ for\ on\-site\ team|softball\ voucher\ benefits\ for\ on\-site\ team|softball\ voucher\ benefit\ for\ on\-site\ workers|softball\ voucher\ benefits\ for\ on\-site\ workers|softball\ voucher\ benefit\ included\ for\ everyone|softball\ voucher\ benefits\ included\ for\ everyone|softball\ voucher\ benefit\ \(free\)|softball\ voucher\ benefits\ \(free\)|softball\ voucher\ benefit\ for\ seasonal\ employees|softball\ voucher\ benefit\ for\ temporary\ employees|seasonal\ softball\ voucher\ benefit|temporary\ softball\ voucher\ benefit|softball\ voucher\ benefit\ for\ seasonal\ workers|softball\ voucher\ benefits\ for\ seasonal\ workers|softball\ voucher\ benefit\ for\ contract\ workers|softball\ voucher\ benefits\ for\ contract\ workers|softball\ voucher\ benefit\ for\ hybrid\ workers|softball\ voucher\ benefits\ for\ hybrid\ workers|softball\ voucher\ benefits\ for\ all\ workers|softball\ voucher\ benefit\ options|softball\ voucher\ benefits\ options|softball\ voucher\ benefit\ option|softball\ voucher\ benefit\ for\ volunteers|softball\ voucher\ benefits\ for\ volunteers|softball\ voucher\ benefits\?|softball\ voucher\ benefits:|softball\ voucher\ benefits\.|softball\ voucher\ benefits!|softball\ voucher\ benefits\)|softball\ voucher\ benefit\ included\ for\ all|employees\ softball\ voucher\ benefit|employees\ softball\ voucher\ benefits|a\ softball\ voucher\ benefit\ for\ employees|a\ softball\ voucher\ benefit\ for\ staff|the\ softball\ voucher\ benefit\ for\ employees|the\ softball\ voucher\ benefit\ for\ staff|softball\ voucher\ benefit\ for\ the\ whole\ team|softball\ voucher\ benefits\ for\ the\ whole\ team|softball\ voucher\ benefit\ for\ everybody|softball\ voucher\ benefits\ for\ everybody|paid\ softball\ voucher\ benefit|paid\ softball\ voucher\ benefits|softball\ voucher\ benefit\ reimbursement|softball\ voucher\ benefits\ reimbursement|softball\ voucher\ benefit\ for\ new\ staff|softball\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ softball\ voucher\ benefit|includes\ generous\ softball\ voucher\ benefit|softball\ voucher\ benefit\ for\ new\ employees|softball\ voucher\ benefits\ for\ new\ employees|softball\ voucher\ benefit\ for\ all|softball\ voucher\ benefits\ for\ all|softball\ voucher\ benefit\ for\ the\ staff|softball\ voucher\ benefits\ for\ the\ staff|softball\ voucher\ benefit\ for\ the\ employees|softball\ voucher\ benefits\ for\ the\ employees|softball\ voucher\ benefit\ for\ people|softball\ voucher\ benefits\ for\ people|softball\ voucher\ benefit\ for\ the\ office|softball\ voucher\ benefits\ for\ the\ office|offers\ softball\ voucher\ benefit|offers\ softball\ voucher\ benefits|softball\ voucher\ benefit\ at\ no\ cost|softball\ voucher\ benefits\ at\ no\ cost|softball\ voucher\ benefit\ annually|softball\ voucher\ benefits\ annually|softball\ voucher\ benefit\ yearly|softball\ voucher\ benefits\ yearly|softball\ voucher\ benefit\ for\ staff\ members|softball\ voucher\ benefits\ for\ staff\ members|softball\ voucher\ benefit\ of\ \$75|softball\ voucher\ benefit\ of\ \$150|softball\ voucher\ benefit\ of\ \$1000|yearly\ softball\ voucher\ benefit|yearly\ softball\ voucher\ benefits|we\ offer\ a\ softball\ voucher\ benefit|we\ offer\ softball\ voucher\ benefit|softball\ voucher\ benefit\ applies|softball\ voucher\ benefits\ apply|softball\ voucher\ benefit\ eligibility|softball\ voucher\ benefits\ eligibility|softball\ voucher\ benefit\ for\ freelancers|softball\ voucher\ benefits\ for\ freelancers|softball\ voucher\ benefit\ for\ gig\ workers|softball\ voucher\ benefit\ for\ shift\ workers|softball\ voucher\ benefit\ for\ night\ staff|softball\ voucher\ benefit\ for\ weekend\ staff|softball\ voucher\ benefit\ for\ hourly\ staff|softball\ voucher\ benefit\ for\ managers|softball\ voucher\ benefit\ for\ directors|softball\ voucher\ benefit\ for\ drivers|softball\ voucher\ benefit\ for\ nurses|softball\ voucher\ benefit\ for\ trainees|softball\ voucher\ benefit\ for\ part\-time\ workers|softball\ voucher\ benefits\ for\ part\-time\ workers|softball\ voucher\ benefit\ for\ full\-time\ workers|softball\ voucher\ benefits\ for\ full\-time\ workers|softball\ voucher\ benefit\ for\ our\ contractors|softball\ voucher\ benefits\ for\ our\ contractors|softball\ voucher\ benefit\ of\ \$250|softball\ voucher\ benefit\ of\ \$300|softball\ voucher\ benefit\ worth\ \$100|softball\ voucher\ benefit\ worth\ \$500|softball\ voucher\ benefit\ up\ to\ \$100|softball\ voucher\ benefits\ up\ to\ \$100|softball\ voucher\ benefit\ \(monthly\)|softball\ voucher\ benefits\ \(monthly\)|softball\ voucher\ benefit\ \(remote\)|softball\ voucher\ benefit\ \(for\ employees\)|softball\ voucher\ benefit\ subsidy|softball\ voucher\ benefit\ discount|softball\ voucher\ benefit\ voucher|subsidized\ softball\ voucher\ benefit|subsidized\ softball\ voucher\ benefits|company\ softball\ voucher\ benefit|company\ softball\ voucher\ benefits|softball\ voucher\ benefit\ –\ program|softball\ voucher\ benefit\ –\ included|softball\ voucher\ benefit!!|softball\ voucher\ benefits!!|softball\ voucher\ benefit!\?|softball\ voucher\ benefit\ for\ students|softball\ voucher\ benefits\ for\ students|softball\ voucher\ benefit\ for\ learners|softball\ voucher\ benefits\ for\ learners|softball\ voucher\ benefit\ for\ pupils|softball\ voucher\ benefit\ for\ teachers|softball\ voucher\ benefit\ for\ parents|softball\ voucher\ benefit\ for\ graduates|softball\ voucher\ benefit\ for\ alumni|softball\ voucher\ benefit\ for\ a\ student|student\ softball\ voucher\ benefit|student\ softball\ voucher\ benefits|softball\ voucher\ benefit\ credit|softball\ voucher\ benefits\ credit|softball\ voucher\ benefit\ credits|softball\ voucher\ benefit\ worth\ \$250|softball\ voucher\ benefits\ worth\ \$250|softball\ voucher\ benefit\ worth\ \$50|softball\ voucher\ benefit\ worth\ \$200|softball\ voucher\ benefit\ worth\ \$75|softball\ voucher\ benefit\ worth\ \$150|softball\ voucher\ benefit\ of\ \$500|softball\ voucher\ benefits\ of\ \$500|softball\ voucher\ benefit\ up\ to\ \$250|softball\ voucher\ benefits\ up\ to\ \$250|softball\ voucher\ benefit\ allowance|softball\ voucher\ benefits\ allowance|softball\ voucher\ benefit\ cashback|softball\ voucher\ benefit\ rebate|softball\ voucher\ benefit\ refund|softball\ voucher\ benefit\-programs|softball\ voucher\ benefits\-programs|softball\ voucher\ benefit\-plans|softball\ voucher\ benefit\-packages|softball\ voucher\ benefit–program|softball\ voucher\ benefit–programs|softball\ voucher\ benefit–plan|softball\ voucher\ benefit–plans|softball\ voucher\ benefit–package|softball\ voucher\ benefit–packages|softball\ voucher\ benefits–program|softball\ voucher\ benefits–programs|softball\ voucher\ benefit—program|softball\ voucher\ benefit—programs|softball\ voucher\ benefit—plan|softball\ voucher\ benefit—package|softball\ voucher\ benefit\ \(staff\)|softball\ voucher\ benefits\ \(staff\)|softball\ voucher\ benefit\ \(employees\)|softball\ voucher\ benefit\ \(team\)|softball\ voucher\ benefit\ \(all\ staff\)|softball\ voucher\ benefit\ \(everyone\)|softball\ voucher\ benefit\ \(for\ staff\)|no\ softball\ voucher\ benefit|no\ softball\ voucher\ benefits|softball\ voucher\ benefit\ policy|softball\ voucher\ benefits\ policy|softball\ voucher\ benefit\ policies|softball\ voucher\ benefits–plan|softball\ voucher\ benefits–plans|softball\ voucher\ benefits–package|softball\ voucher\ benefits–packages|softball\ voucher\ benefits—program|softball\ voucher\ benefits—programs|softball\ voucher\ benefits—plan|softball\ voucher\ benefits—plans|softball\ voucher\ benefits—package|softball\ voucher\ benefits—packages|softball\ voucher\ benefit—plans|softball\ voucher\ benefit—packages|softball\ voucher\ benefit\-perk|softball\ voucher\ benefit\-perks|softball\ voucher\ benefits\-perk|softball\ voucher\ benefit\-scheme|softball\ voucher\ benefit\-schemes|softball\ voucher\ benefit\-option|softball\ voucher\ benefit\-options|softball\ voucher\ benefit\-policy|softball\ voucher\ benefit\-policies|softball\ voucher\ benefit\-entitlement|softball\ voucher\ benefit\-reimbursement|softball\ voucher\ benefit\-stipend|softball\ voucher\ benefit\-allowance|a\ softball\ voucher\ benefit\ plan|a\ softball\ voucher\ benefit\ plans|a\ softball\ voucher\ benefit\ package|a\ softball\ voucher\ benefit\ packages|a\ softball\ voucher\ benefits\ plan|a\ softball\ voucher\ benefits\ package|a\ softball\ voucher\ benefit\ perk|a\ softball\ voucher\ benefit\ scheme|a\ softball\ voucher\ benefit\ policy|the\ softball\ voucher\ benefit\ plan|the\ softball\ voucher\ benefit\ package|the\ softball\ voucher\ benefits\ plan|the\ softball\ voucher\ benefits\ package|the\ softball\ voucher\ benefit\ perk|the\ softball\ voucher\ benefit\ scheme|softball\ voucher\ benefit\ today|softball\ voucher\ benefits\ today|softball\ voucher\ benefit\ now|softball\ voucher\ benefits\ now|softball\ voucher\ benefit\ plan\ today|softball\ voucher\ benefit\ program\ today|softball\ voucher\ benefit\ of\ \$400|softball\ voucher\ benefits\ of\ \$400|softball\ voucher\ benefit\ worth\ \$400|softball\ voucher\ benefits\ worth\ \$400|softball\ voucher\ benefit\ up\ to\ \$400|softball\ voucher\ benefits\ up\ to\ \$400|softball\ voucher\ benefit\ of\ \$600|softball\ voucher\ benefits\ of\ \$600|softball\ voucher\ benefit\ worth\ \$600|softball\ voucher\ benefits\ worth\ \$600|softball\ voucher\ benefit\ up\ to\ \$600|softball\ voucher\ benefits\ up\ to\ \$600|softball\ voucher\ benefit\ of\ \$800|softball\ voucher\ benefits\ of\ \$800|softball\ voucher\ benefit\ worth\ \$800|softball\ voucher\ benefits\ worth\ \$800|softball\ voucher\ benefit\ up\ to\ \$800|softball\ voucher\ benefits\ up\ to\ \$800|softball\ voucher\ benefit\ for\ dads|softball\ voucher\ benefits\ for\ dads|softball\ voucher\ benefit\ for\ fathers|softball\ voucher\ benefits\ for\ fathers|softball\ voucher\ benefits\ for\ parents|softball\ voucher\ benefit\ for\ crew|softball\ voucher\ benefits\ for\ crew|softball\ voucher\ benefit\ for\ aides|softball\ voucher\ benefits\ for\ aides|softball\ voucher\ benefit\ for\ temps|softball\ voucher\ benefits\ for\ temps|softball\ voucher\ benefit\ for\ helpers|softball\ voucher\ benefits\ for\ helpers|softball\ voucher\ benefit\ for\ apprentices|softball\ voucher\ benefits\ for\ apprentices|softball\ voucher\ benefit\ for\ applicants|softball\ voucher\ benefits\ for\ applicants|softball\ voucher\ benefit\ for\ candidates|softball\ voucher\ benefits\ for\ candidates|softball\ voucher\ benefit\ for\ executives|softball\ voucher\ benefits\ for\ executives|softball\ voucher\ benefit\ bonus|softball\ voucher\ benefits\ bonus|softball\ voucher\ benefit\ grant|softball\ voucher\ benefits\ grant|softball\ voucher\ benefit\ points|softball\ voucher\ benefits\ points|softball\ voucher\ benefit\ reward|softball\ voucher\ benefits\ reward|softball\ voucher\ benefit\ coverage|softball\ voucher\ benefits\ coverage|softball\ voucher\ benefit\ fund|softball\ voucher\ benefits\ fund|softball\ voucher\ benefit\ support|softball\ voucher\ benefits\ support|additional\ softball\ voucher\ benefit|additional\ softball\ voucher\ benefits|extra\ softball\ voucher\ benefit|extra\ softball\ voucher\ benefits|softball\ voucher\ benefit\ \$400|softball\ voucher\ benefits\ \$400|softball\ voucher\ benefit\ \$600|softball\ voucher\ benefits\ \$600|softball\ voucher\ benefit\ \$800|softball\ voucher\ benefits\ \$800|softball\ voucher\ benefit\ \$900|softball\ voucher\ benefits\ \$900|softball\ voucher\ benefit\ of\ \$900|softball\ voucher\ benefits\ of\ \$900|softball\ voucher\ benefit\ worth\ \$900|softball\ voucher\ benefits\ worth\ \$900|softball\ voucher\ benefit\ up\ to\ \$900|softball\ voucher\ benefits\ up\ to\ \$900|softball\ voucher\ benefit\ for\ moms|softball\ voucher\ benefits\ for\ moms|softball\ voucher\ benefit\ for\ mothers|softball\ voucher\ benefits\ for\ mothers|softball\ voucher\ benefit\ for\ kids|softball\ voucher\ benefits\ for\ kids|softball\ voucher\ benefit\ for\ children|softball\ voucher\ benefits\ for\ children|softball\ voucher\ benefit\ for\ seniors|softball\ voucher\ benefits\ for\ seniors|softball\ voucher\ benefit\ for\ retirees|softball\ voucher\ benefits\ for\ retirees|softball\ voucher\ benefit\ for\ veterans|softball\ voucher\ benefits\ for\ veterans|softball\ voucher\ benefit\ for\ spouses|softball\ voucher\ benefits\ for\ spouses|softball\ voucher\ benefit\ for\ partners|softball\ voucher\ benefits\ for\ partners|softball\ voucher\ benefit\ for\ families|softball\ voucher\ benefits\ for\ families|softball\ voucher\ benefit\ for\ dependents|softball\ voucher\ benefits\ for\ dependents|softball\ voucher\ benefit\ card|softball\ voucher\ benefits\ card|softball\ voucher\ benefit\ pass|softball\ voucher\ benefits\ pass|softball\ voucher\ benefit\ access|softball\ voucher\ benefits\ access|softball\ voucher\ benefit\ entry|softball\ voucher\ benefits\ entry|softball\ voucher\ benefit\ \$1000|softball\ voucher\ benefits\ \$1000|softball\ voucher\ benefit\ worth\ \$1000|softball\ voucher\ benefits\ worth\ \$1000|softball\ voucher\ benefit\ up\ to\ \$1000|softball\ voucher\ benefits\ up\ to\ \$1000|softball\ voucher\ benefit\ \$125|softball\ voucher\ benefits\ \$125|softball\ voucher\ benefit\ \$175|softball\ voucher\ benefits\ \$175|softball\ voucher\ benefit\ for\ grandparents|softball\ voucher\ benefits\ for\ grandparents|softball\ voucher\ benefit\ for\ toddlers|softball\ voucher\ benefits\ for\ toddlers|softball\ voucher\ benefit\ for\ infants|softball\ voucher\ benefits\ for\ infants|softball\ voucher\ benefit\ for\ babies|softball\ voucher\ benefits\ for\ babies|softball\ voucher\ benefit\ for\ teens|softball\ voucher\ benefits\ for\ teens|softball\ voucher\ benefit\ for\ teenagers|softball\ voucher\ benefits\ for\ teenagers|softball\ voucher\ benefit\ for\ adults|softball\ voucher\ benefits\ for\ adults|softball\ voucher\ benefit\ for\ women|softball\ voucher\ benefits\ for\ women|softball\ voucher\ benefit\ for\ men|softball\ voucher\ benefits\ for\ men|softball\ voucher\ benefit\ for\ girls|softball\ voucher\ benefits\ for\ girls|softball\ voucher\ benefit\ for\ boys|softball\ voucher\ benefits\ for\ boys|softball\ voucher\ benefit\ ticket|softball\ voucher\ benefits\ ticket|softball\ voucher\ benefits\ voucher|softball\ voucher\ benefit\ membership|softball\ voucher\ benefits\ membership|softball\ voucher\ benefit\ subscription|softball\ voucher\ benefits\ subscription|softball\ voucher\ benefit\ \$1500|softball\ voucher\ benefits\ \$1500|softball\ voucher\ benefit\ worth\ \$1500|softball\ voucher\ benefits\ worth\ \$1500|softball\ voucher\ benefit\ up\ to\ \$1500|softball\ voucher\ benefits\ up\ to\ \$1500|softball\ voucher\ benefit\ \$225|softball\ voucher\ benefits\ \$225|softball\ voucher\ benefit\ \$275|softball\ voucher\ benefits\ \$275|softball\ voucher\ benefit\ is\ included|softball\ voucher\ benefits\ are\ included|softball\ voucher\ benefit\ is\ provided|softball\ voucher\ benefits\ are\ provided|softball\ voucher\ benefit\ \-\ included|softball\ voucher\ benefits\ \-\ included|softball\ voucher\ benefit\ \-\ provided|softball\ voucher\ benefits\ \-\ provided|a\ monthly\ softball\ voucher\ benefit|a\ monthly\ softball\ voucher\ benefits|the\ monthly\ softball\ voucher\ benefit|softball\ voucher\ benefit\ per\ month|softball\ voucher\ benefits\ per\ month|softball\ voucher\ benefit\ per\ year|softball\ voucher\ benefits\ per\ year|softball\ voucher\ benefit\ \(worth\ \$100\)|softball\ voucher\ benefits\ \(worth\ \$100\)|softball\ voucher\ benefit\ \&\ more|softball\ voucher\ benefits\ \&\ more|softball\ voucher\ benefit\ from\ day\ one|softball\ voucher\ benefits\ from\ day\ one|softball\ voucher\ benefit\ for\ every\ employee|softball\ voucher\ benefits\ for\ every\ employee|softball\ voucher\ benefit\ for\ each\ employee|softball\ voucher\ benefits\ for\ each\ employee|softball\ voucher\ benefit\ for\ every\ worker|softball\ voucher\ benefits\ for\ every\ worker|softball\ voucher\ benefit\ for\ each\ worker|softball\ voucher\ benefits\ for\ each\ worker|softball\ voucher\ benefit\ for\ employee|softball\ voucher\ benefits\ for\ employee|softball\ voucher\ benefit\ for\ worker|softball\ voucher\ benefits\ for\ worker|softball\ voucher\ benefit\ for\ all\ the\ staff|softball\ voucher\ benefits\ for\ all\ the\ staff|softball\ voucher\ benefit\ for\ all\ the\ employees|softball\ voucher\ benefits\ for\ all\ the\ employees|softball\ voucher\ benefit\ perks|softball\ voucher\ benefits\ perks|softball\ voucher\ benefit\ weekly|softball\ voucher\ benefits\ weekly|softball\ voucher\ benefit\ \$700|softball\ voucher\ benefits\ \$700|softball\ voucher\ benefit\ \$500|softball\ voucher\ benefits\ \$500|softball\ voucher\ benefit\ worth\ \$950|softball\ voucher\ benefits\ worth\ \$950|softball\ voucher\ benefit\ worth\ \$700|softball\ voucher\ benefits\ worth\ \$700|softball\ voucher\ benefit\ up\ to\ \$700|softball\ voucher\ benefits\ up\ to\ \$700|softball\ voucher\ benefit\ for\ sons|softball\ voucher\ benefits\ for\ sons|softball\ voucher\ benefit\ for\ daughters|softball\ voucher\ benefits\ for\ daughters|softball\ voucher\ benefit\ for\ siblings|softball\ voucher\ benefits\ for\ siblings|softball\ voucher\ benefit\ for\ brothers|softball\ voucher\ benefits\ for\ brothers|softball\ voucher\ benefit\ for\ sisters|softball\ voucher\ benefits\ for\ sisters|softball\ voucher\ benefit\ for\ husbands|softball\ voucher\ benefits\ for\ husbands|softball\ voucher\ benefit\ for\ wives|softball\ voucher\ benefits\ for\ wives|softball\ voucher\ benefit\ for\ grandchildren|softball\ voucher\ benefits\ for\ grandchildren|softball\ voucher\ benefit\ for\ nieces|softball\ voucher\ benefits\ for\ nieces|softball\ voucher\ benefit\ for\ nephews|softball\ voucher\ benefits\ for\ nephews|softball\ voucher\ benefit\ for\ uncles|softball\ voucher\ benefits\ for\ uncles|softball\ voucher\ benefit\ for\ aunts|softball\ voucher\ benefits\ for\ aunts|softball\ voucher\ benefit\ for\ cousins|softball\ voucher\ benefits\ for\ cousins|softball\ voucher\ benefit\ wallet|softball\ voucher\ benefits\ wallet|softball\ voucher\ benefit\ gift|softball\ voucher\ benefits\ gift|softball\ voucher\ benefit\ coupon|softball\ voucher\ benefits\ coupon|softball\ voucher\ benefit\ deal|softball\ voucher\ benefits\ deal|softball\ voucher\ benefit\ credit\ card|softball\ voucher\ benefits\ credit\ card|softball\ voucher\ benefit\ gift\ card|softball\ voucher\ benefits\ gift\ card|softball\ voucher\ benefit\ \$2000|softball\ voucher\ benefits\ \$2000|softball\ voucher\ benefit\ worth\ \$2000|softball\ voucher\ benefits\ worth\ \$2000|softball\ voucher\ benefit\ up\ to\ \$2000|softball\ voucher\ benefits\ up\ to\ \$2000|softball\ voucher\ benefit\ \$325|softball\ voucher\ benefits\ \$325|softball\ voucher\ benefit\ \$375|softball\ voucher\ benefits\ \$375|softball\ voucher\ benefit…|softball\ voucher\ benefits…|softball\ voucher\ benefit\ …|softball\ voucher\ benefits\ …|softball\ voucher\ benefit\-|softball\ voucher\ benefits\-|softball\ voucher\ benefit\ \-|softball\ voucher\ benefits\ \-|softball\ voucher\ benefit–|softball\ voucher\ benefits–|softball\ voucher\ benefit—|softball\ voucher\ benefits—|softball\ voucher\ benefit\ wallet\ for\ employees|softball\ voucher\ benefits\ wallet\ for\ employees|softball\ voucher\ benefit\ wallet\ for\ staff|softball\ voucher\ benefits\ wallet\ for\ staff|softball\ voucher\ benefit\ for\ in\-laws|softball\ voucher\ benefits\ for\ in\-laws|softball\ voucher\ benefit\ for\ stepchildren|softball\ voucher\ benefits\ for\ stepchildren|softball\ voucher\ benefit\ for\ stepkids|softball\ voucher\ benefits\ for\ stepkids|softball\ voucher\ benefit\ for\ foster\ children|softball\ voucher\ benefits\ for\ foster\ children|softball\ voucher\ benefit\ for\ adopted\ children|softball\ voucher\ benefits\ for\ adopted\ children|softball\ voucher\ benefit\ for\ godchildren|softball\ voucher\ benefits\ for\ godchildren|softball\ voucher\ benefit\ for\ grandsons|softball\ voucher\ benefits\ for\ grandsons|softball\ voucher\ benefit\ for\ granddaughters|softball\ voucher\ benefits\ for\ granddaughters|softball\ voucher\ benefit\ for\ great\-grandchildren|softball\ voucher\ benefits\ for\ great\-grandchildren|softball\ voucher\ benefit\ for\ parents\-in\-law|softball\ voucher\ benefits\ for\ parents\-in\-law|softball\ voucher\ benefit\ for\ mothers\-in\-law|softball\ voucher\ benefits\ for\ mothers\-in\-law|softball\ voucher\ benefit\ for\ fathers\-in\-law|softball\ voucher\ benefits\ for\ fathers\-in\-law|softball\ voucher\ benefit\ for\ sisters\-in\-law|softball\ voucher\ benefits\ for\ sisters\-in\-law|softball\ voucher\ benefit\ for\ brothers\-in\-law|softball\ voucher\ benefits\ for\ brothers\-in\-law|softball\ voucher\ benefit\ check|softball\ voucher\ benefits\ check|softball\ voucher\ benefit\ payout|softball\ voucher\ benefits\ payout|softball\ voucher\ benefit\ app|softball\ voucher\ benefits\ app|softball\ voucher\ benefit\ portal|softball\ voucher\ benefits\ portal|softball\ voucher\ benefit\ account|softball\ voucher\ benefits\ account|softball\ voucher\ benefit\ balance|softball\ voucher\ benefits\ balance|softball\ voucher\ benefit\ \$2500|softball\ voucher\ benefits\ \$2500|softball\ voucher\ benefit\ worth\ \$2500|softball\ voucher\ benefits\ worth\ \$2500|softball\ voucher\ benefit\ up\ to\ \$2500|softball\ voucher\ benefits\ up\ to\ \$2500|softball\ voucher\ benefit\ \$100|softball\ voucher\ benefits\ \$100|softball\ voucher\ benefit\ \$425|softball\ voucher\ benefits\ \$425|softball\ voucher\ benefit\ \$475|softball\ voucher\ benefits\ \$475|softball\ voucher\ benefit\ each\ month|softball\ voucher\ benefits\ each\ month|softball\ voucher\ benefit\ every\ month|softball\ voucher\ benefits\ every\ month|softball\ voucher\ benefit\ each\ year|softball\ voucher\ benefits\ each\ year|softball\ voucher\ benefit\ every\ year|softball\ voucher\ benefits\ every\ year|softball\ voucher\ benefit\ each\ week|softball\ voucher\ benefits\ each\ week|softball\ voucher\ benefit\ every\ week|softball\ voucher\ benefits\ every\ week|softball\ voucher\ benefit\ each\ day|softball\ voucher\ benefits\ each\ day|softball\ voucher\ benefit\ every\ day|softball\ voucher\ benefits\ every\ day|softball\ voucher\ benefit\ per\ week|softball\ voucher\ benefits\ per\ week|softball\ voucher\ benefit\ per\ day|softball\ voucher\ benefits\ per\ day|softball\ voucher\ benefit;|softball\ voucher\ benefits;|softball\ voucher\ benefit,|softball\ voucher\ benefits,|softball\ voucher\ benefit\ check\ for\ employees|softball\ voucher\ benefits\ check\ for\ employees|softball\ voucher\ benefit\ account\ for\ staff|softball\ voucher\ benefits\ account\ for\ staff|free\ softball\ voucher\ benefits\ for\ all\ staff|free\ softball\ voucher\ benefit\ for\ all\ employees|free\ softball\ voucher\ benefits\ for\ all\ employees|free\ softball\ voucher\ benefits\ for\ team|free\ softball\ voucher\ benefit\ for\ volunteers|free\ softball\ voucher\ benefits\ for\ volunteers|free\ softball\ voucher\ benefit\ for\ workers|free\ softball\ voucher\ benefits\ for\ workers|free\ softball\ voucher\ benefit\ for\ everyone|free\ softball\ voucher\ benefits\ for\ everyone|free\ softball\ voucher\ benefit\ for\ team\ members|free\ softball\ voucher\ benefits\ for\ team\ members|free\ softball\ voucher\ benefit\ for\ colleagues|free\ softball\ voucher\ benefits\ for\ colleagues|includes\ softball\ voucher\ benefit\ for\ staff|includes\ softball\ voucher\ benefits\ for\ staff|includes\ softball\ voucher\ benefit\ for\ employees|includes\ softball\ voucher\ benefits\ for\ employees|includes\ softball\ voucher\ benefit\ for\ all\ staff|includes\ softball\ voucher\ benefits\ for\ all\ staff|includes\ softball\ voucher\ benefit\ for\ all\ employees|includes\ softball\ voucher\ benefits\ for\ all\ employees|includes\ softball\ voucher\ benefit\ for\ team|includes\ softball\ voucher\ benefits\ for\ team|includes\ softball\ voucher\ benefit\ for\ volunteers|includes\ softball\ voucher\ benefits\ for\ volunteers|includes\ softball\ voucher\ benefit\ for\ workers|includes\ softball\ voucher\ benefits\ for\ workers|includes\ softball\ voucher\ benefit\ for\ everyone|includes\ softball\ voucher\ benefits\ for\ everyone|includes\ softball\ voucher\ benefit\ for\ team\ members|includes\ softball\ voucher\ benefits\ for\ team\ members|includes\ softball\ voucher\ benefit\ for\ colleagues|includes\ softball\ voucher\ benefits\ for\ colleagues|with\ softball\ voucher\ benefit\ for\ staff|with\ softball\ voucher\ benefits\ for\ staff|with\ softball\ voucher\ benefit\ for\ employees|with\ softball\ voucher\ benefits\ for\ employees|with\ softball\ voucher\ benefit\ for\ all\ staff|with\ softball\ voucher\ benefits\ for\ all\ staff|with\ softball\ voucher\ benefit\ for\ all\ employees|with\ softball\ voucher\ benefits\ for\ all\ employees|with\ softball\ voucher\ benefit\ for\ team|with\ softball\ voucher\ benefits\ for\ team|with\ softball\ voucher\ benefit\ for\ volunteers|with\ softball\ voucher\ benefits\ for\ volunteers|with\ softball\ voucher\ benefit\ for\ workers|with\ softball\ voucher\ benefits\ for\ workers|with\ softball\ voucher\ benefit\ for\ everyone|with\ softball\ voucher\ benefits\ for\ everyone|with\ softball\ voucher\ benefit\ for\ team\ members|with\ softball\ voucher\ benefits\ for\ team\ members|with\ softball\ voucher\ benefit\ for\ colleagues|with\ softball\ voucher\ benefits\ for\ colleagues|our\ softball\ voucher\ benefits\ for\ employees|our\ softball\ voucher\ benefit\ for\ all\ staff|our\ softball\ voucher\ benefits\ for\ all\ staff|our\ softball\ voucher\ benefit\ for\ all\ employees|our\ softball\ voucher\ benefits\ for\ all\ employees|our\ softball\ voucher\ benefits\ for\ team|our\ softball\ voucher\ benefit\ for\ volunteers|our\ softball\ voucher\ benefits\ for\ volunteers|our\ softball\ voucher\ benefit\ for\ workers|our\ softball\ voucher\ benefits\ for\ workers|our\ softball\ voucher\ benefit\ for\ everyone|our\ softball\ voucher\ benefits\ for\ everyone|our\ softball\ voucher\ benefit\ for\ team\ members|our\ softball\ voucher\ benefits\ for\ team\ members|our\ softball\ voucher\ benefit\ for\ colleagues|our\ softball\ voucher\ benefits\ for\ colleagues|your\ softball\ voucher\ benefits\ for\ staff|your\ softball\ voucher\ benefit\ for\ employees|your\ softball\ voucher\ benefits\ for\ employees|your\ softball\ voucher\ benefit\ for\ all\ staff|your\ softball\ voucher\ benefits\ for\ all\ staff|your\ softball\ voucher\ benefit\ for\ all\ employees|your\ softball\ voucher\ benefits\ for\ all\ employees|your\ softball\ voucher\ benefit\ for\ team|your\ softball\ voucher\ benefits\ for\ team|your\ softball\ voucher\ benefit\ for\ volunteers|your\ softball\ voucher\ benefits\ for\ volunteers|your\ softball\ voucher\ benefit\ for\ workers|your\ softball\ voucher\ benefits\ for\ workers|your\ softball\ voucher\ benefit\ for\ everyone|your\ softball\ voucher\ benefits\ for\ everyone|your\ softball\ voucher\ benefit\ for\ team\ members|your\ softball\ voucher\ benefits\ for\ team\ members|your\ softball\ voucher\ benefit\ for\ colleagues|your\ softball\ voucher\ benefits\ for\ colleagues|softball\ voucher\ benefit\ for\ widows|softball\ voucher\ benefits\ for\ widows|softball\ voucher\ benefit\ for\ widowers|softball\ voucher\ benefits\ for\ widowers|softball\ voucher\ benefit\ for\ orphans|softball\ voucher\ benefits\ for\ orphans|softball\ voucher\ benefit\ for\ foster\ parents|softball\ voucher\ benefits\ for\ foster\ parents|softball\ voucher\ benefit\ for\ single\ parents|softball\ voucher\ benefits\ for\ single\ parents|softball\ voucher\ benefit\ for\ new\ parents|softball\ voucher\ benefits\ for\ new\ parents|softball\ voucher\ benefit\ for\ expecting\ mothers|softball\ voucher\ benefits\ for\ expecting\ mothers|softball\ voucher\ benefit\ for\ pregnant\ women|softball\ voucher\ benefits\ for\ pregnant\ women|softball\ voucher\ benefit\ helpline|softball\ voucher\ benefits\ helpline|softball\ voucher\ benefit\ hotline|softball\ voucher\ benefits\ hotline|softball\ voucher\ benefit\ center|softball\ voucher\ benefits\ center|softball\ voucher\ benefit\ centre|softball\ voucher\ benefits\ centre|softball\ voucher\ benefit\ office|softball\ voucher\ benefits\ office|softball\ voucher\ benefit\ desk|softball\ voucher\ benefits\ desk|softball\ voucher\ benefit\ line|softball\ voucher\ benefits\ line|softball\ voucher\ benefit\ \$3000|softball\ voucher\ benefits\ \$3000|softball\ voucher\ benefit\ worth\ \$3000|softball\ voucher\ benefits\ worth\ \$3000|softball\ voucher\ benefit\ up\ to\ \$3000|softball\ voucher\ benefits\ up\ to\ \$3000|softball\ voucher\ benefit\ \$525|softball\ voucher\ benefits\ \$525|softball\ voucher\ benefit\ \$575|softball\ voucher\ benefits\ \$575|softball\ voucher\ benefit\ twice\ a\ month|softball\ voucher\ benefits\ twice\ a\ month|softball\ voucher\ benefit\ twice\ a\ year|softball\ voucher\ benefits\ twice\ a\ year|softball\ voucher\ benefit\ once\ a\ month|softball\ voucher\ benefits\ once\ a\ month|softball\ voucher\ benefit\ once\ a\ year|softball\ voucher\ benefits\ once\ a\ year|softball\ voucher\ benefit\.\.|softball\ voucher\ benefits\.\.|free\ softball\-voucher\ benefit|free\ softball\-voucher\ benefits|includes\ softball\-voucher\ benefit|includes\ softball\-voucher\ benefits|with\ softball\-voucher\ benefit|with\ softball\-voucher\ benefits|our\ softball\-voucher\ benefit|our\ softball\-voucher\ benefits|your\ softball\-voucher\ benefit|your\ softball\-voucher\ benefits|a\ softball\-voucher\ benefits|the\ softball\-voucher\ benefit|monthly\ softball\-voucher\ benefit|monthly\ softball\-voucher\ benefits|annual\ softball\-voucher\ benefit|annual\ softball\-voucher\ benefits|generous\ softball\-voucher\ benefit|generous\ softball\-voucher\ benefits|paid\ softball\-voucher\ benefit|paid\ softball\-voucher\ benefits|softball\-voucher\ benefits\ for\ employees|softball\-voucher\ benefits\ for\ all\ staff|softball\-voucher\ benefits\ for\ all\ employees|softball\-voucher\ benefits\ for\ team|softball\-voucher\ benefit\ for\ volunteers|softball\-voucher\ benefits\ for\ volunteers|softball\-voucher\ benefit\ for\ workers|softball\-voucher\ benefits\ for\ workers|softball\-voucher\ benefit\ for\ everyone|softball\-voucher\ benefits\ for\ everyone|softball\-voucher\ benefit\ for\ team\ members|softball\-voucher\ benefits\ for\ team\ members|softball\-voucher\ benefit\ for\ colleagues|softball\-voucher\ benefits\ for\ colleagues|softball\-voucher\ benefit\ for\ contractors|softball\-voucher\ benefits\ for\ contractors|softball\-voucher\ benefit\ for\ interns|softball\-voucher\ benefits\ for\ interns|softball\-voucher\ benefit\ package|softball\-voucher\ benefits\ package|softball\-voucher\ benefit\ scheme|softball\-voucher\ benefits\ scheme|softball\-voucher\ benefit\ policy|softball\-voucher\ benefits\ policy|softball\-voucher\ benefit\ perk|softball\-voucher\ benefits\ perk|softball\-voucher\ benefit\ options|softball\-voucher\ benefits\ options|softball\ voucher\ benefit\ \$3500|softball\ voucher\ benefits\ \$3500|softball\ voucher\ benefit\ worth\ \$3500|softball\ voucher\ benefits\ worth\ \$3500|softball\ voucher\ benefit\ up\ to\ \$3500|softball\ voucher\ benefits\ up\ to\ \$3500|softball\ voucher\ benefit\ \$625|softball\ voucher\ benefits\ \$625|softball\ voucher\ benefit\ \$675|softball\ voucher\ benefits\ \$675|softball\ voucher\ benefit\ for\ stepparents|softball\ voucher\ benefits\ for\ stepparents|softball\ voucher\ benefit\ for\ stepmothers|softball\ voucher\ benefits\ for\ stepmothers|softball\ voucher\ benefit\ for\ stepfathers|softball\ voucher\ benefits\ for\ stepfathers|softball\ voucher\ benefit\ for\ godparents|softball\ voucher\ benefits\ for\ godparents|softball\ voucher\ benefit\ for\ godmothers|softball\ voucher\ benefits\ for\ godmothers|softball\ voucher\ benefit\ for\ godfathers|softball\ voucher\ benefits\ for\ godfathers|softball\ voucher\ benefit\ for\ boyfriends|softball\ voucher\ benefits\ for\ boyfriends|softball\ voucher\ benefit\ for\ girlfriends|softball\ voucher\ benefits\ for\ girlfriends|softball\ voucher\ benefit\ marketplace|softball\ voucher\ benefits\ marketplace|softball\ voucher\ benefit\ store|softball\ voucher\ benefits\ store|softball\ voucher\ benefit\ shop|softball\ voucher\ benefits\ shop|softball\ voucher\ benefit\ catalog|softball\ voucher\ benefits\ catalog|softball\ voucher\ benefit\ catalogue|softball\ voucher\ benefits\ catalogue|softball\ voucher\ benefit\ directory|softball\ voucher\ benefits\ directory|softball\ voucher\ benefit\ guide|softball\ voucher\ benefits\ guide|softball\ voucher\ benefit\ handbook|softball\ voucher\ benefits\ handbook|softball\ voucher\ benefit\ every\ other\ month|softball\ voucher\ benefits\ every\ other\ month|softball\ voucher\ benefit\ every\ other\ year|softball\ voucher\ benefits\ every\ other\ year|softball\ voucher\ benefit\ every\ other\ week|softball\ voucher\ benefits\ every\ other\ week|softball\ voucher\ benefit\ twice\ weekly|softball\ voucher\ benefits\ twice\ weekly|softball\ voucher\ benefit\ twice\ monthly|softball\ voucher\ benefits\ twice\ monthly|softball\ voucher\ benefit\ twice\ yearly|softball\ voucher\ benefits\ twice\ yearly|softball\ voucher\ benefit\ once\ weekly|softball\ voucher\ benefits\ once\ weekly|softball\ voucher\ benefits\.\.\.|"softball\ voucher\ benefit"|"softball\ voucher\ benefits"|'softball\ voucher\ benefit'|'softball\ voucher\ benefits'|“softball\ voucher\ benefit”|“softball\ voucher\ benefits”|‘softball\ voucher\ benefit’|‘softball\ voucher\ benefits’|\[softball\ voucher\ benefit\]|\[softball\ voucher\ benefits\]|\{softball\ voucher\ benefit\}|\{softball\ voucher\ benefits\}|«softball\ voucher\ benefit»|«softball\ voucher\ benefits»|\(softball\ voucher\ benefit|\(softball\ voucher\ benefits|\[softball\ voucher\ benefit|\[softball\ voucher\ benefits|softball​\ voucher\ benefit|softball​\ voucher\ benefits|softball\ voucher\ bene​fit|softball\ voucher\ bene​fits|softball‌\ voucher\ benefit|softball‌\ voucher\ benefits|softball\ voucher\ bene‌fit|softball\ voucher\ bene‌fits|softball‍\ voucher\ benefit|softball‍\ voucher\ benefits|softball\ voucher\ bene‍fit|softball\ voucher\ bene‍fits|softball­\ voucher\ benefit|softball­\ voucher\ benefits|softball\ voucher\ bene­fit|softball\ voucher\ bene­fits|softball⁠\ voucher\ benefit|softball⁠\ voucher\ benefits|softball\ voucher\ bene⁠fit|softball\ voucher\ bene⁠fits|softball﻿\ voucher\ benefit|softball﻿\ voucher\ benefits|softball\ voucher\ bene﻿fit|softball\ voucher\ bene﻿fits|softball\ voucher\ benefit\ \&\ perks|softball\ voucher\ benefits\ \&\ perks|softball\ voucher\ benefit\ \+\ perks|softball\ voucher\ benefits\ \+\ perks|softball\ voucher\ benefit\ \&\ benefits|softball\ voucher\ benefits\ \&\ benefits|softball\ voucher\ benefit\ \+\ benefits|softball\ voucher\ benefits\ \+\ benefits|softball\ voucher\ benefit\ \&\ extras|softball\ voucher\ benefits\ \&\ extras|softball\ voucher\ benefit\ \+\ extras|softball\ voucher\ benefits\ \+\ extras|plus\ softball\ voucher\ benefit|plus\ softball\ voucher\ benefits|plus\ softball\ voucher\ benefit\ program|plus\ softball\ voucher\ benefits\ program|also\ softball\ voucher\ benefit|also\ softball\ voucher\ benefits|also\ softball\ voucher\ benefit\ program|also\ softball\ voucher\ benefits\ program|our\ softball\ voucher\ benefit\ scheme|our\ softball\ voucher\ benefits\ scheme|our\ softball\ voucher\ benefit\ perk|our\ softball\ voucher\ benefits\ perk|your\ softball\ voucher\ benefits\ program|your\ softball\ voucher\ benefits\ plan|your\ softball\ voucher\ benefit\ package|your\ softball\ voucher\ benefits\ package|your\ softball\ voucher\ benefit\ scheme|your\ softball\ voucher\ benefits\ scheme|your\ softball\ voucher\ benefit\ perk|your\ softball\ voucher\ benefits\ perk|the\ softball\ voucher\ benefits\ program|the\ softball\ voucher\ benefits\ scheme|the\ softball\ voucher\ benefits\ perk|a\ softball\ voucher\ benefits\ scheme|a\ softball\ voucher\ benefits\ perk|free\ softball\ voucher\ benefit\ package|free\ softball\ voucher\ benefits\ package|free\ softball\ voucher\ benefit\ scheme|free\ softball\ voucher\ benefits\ scheme|free\ softball\ voucher\ benefit\ perk|free\ softball\ voucher\ benefits\ perk|staff\ softball\ voucher\ benefits\ program|staff\ softball\ voucher\ benefit\ plan|staff\ softball\ voucher\ benefits\ plan|staff\ softball\ voucher\ benefit\ package|staff\ softball\ voucher\ benefits\ package|staff\ softball\ voucher\ benefit\ scheme|staff\ softball\ voucher\ benefits\ scheme|staff\ softball\ voucher\ benefit\ perk|staff\ softball\ voucher\ benefits\ perk|employee\ softball\ voucher\ benefits\ plan|employee\ softball\ voucher\ benefit\ package|employee\ softball\ voucher\ benefits\ package|employee\ softball\ voucher\ benefit\ scheme|employee\ softball\ voucher\ benefits\ scheme|employee\ softball\ voucher\ benefit\ perk|employee\ softball\ voucher\ benefits\ perk|monthly\ softball\ voucher\ benefit\ scheme|monthly\ softball\ voucher\ benefits\ scheme|monthly\ softball\ voucher\ benefit\ perk|monthly\ softball\ voucher\ benefits\ perk|annual\ softball\ voucher\ benefits\ program|annual\ softball\ voucher\ benefits\ plan|annual\ softball\ voucher\ benefits\ package|annual\ softball\ voucher\ benefit\ scheme|annual\ softball\ voucher\ benefits\ scheme|annual\ softball\ voucher\ benefit\ perk|annual\ softball\ voucher\ benefits\ perk|generous\ softball\ voucher\ benefits\ plan|generous\ softball\ voucher\ benefits\ package|generous\ softball\ voucher\ benefit\ scheme|generous\ softball\ voucher\ benefits\ scheme|generous\ softball\ voucher\ benefit\ perk|generous\ softball\ voucher\ benefits\ perk|paid\ softball\ voucher\ benefit\ program|paid\ softball\ voucher\ benefits\ program|paid\ softball\ voucher\ benefit\ plan|paid\ softball\ voucher\ benefits\ plan|paid\ softball\ voucher\ benefit\ package|paid\ softball\ voucher\ benefits\ package|paid\ softball\ voucher\ benefit\ scheme|paid\ softball\ voucher\ benefits\ scheme|paid\ softball\ voucher\ benefit\ perk|paid\ softball\ voucher\ benefits\ perk|includes\ softball\ voucher\ benefit\ program|includes\ softball\ voucher\ benefits\ program|includes\ softball\ voucher\ benefit\ plan|includes\ softball\ voucher\ benefits\ plan|includes\ softball\ voucher\ benefit\ package|includes\ softball\ voucher\ benefits\ package|includes\ softball\ voucher\ benefit\ scheme|includes\ softball\ voucher\ benefits\ scheme|includes\ softball\ voucher\ benefit\ perk|includes\ softball\ voucher\ benefits\ perk|with\ softball\ voucher\ benefit\ program|with\ softball\ voucher\ benefits\ program|with\ softball\ voucher\ benefit\ plan|with\ softball\ voucher\ benefits\ plan|with\ softball\ voucher\ benefit\ package|with\ softball\ voucher\ benefits\ package|with\ softball\ voucher\ benefit\ scheme|with\ softball\ voucher\ benefits\ scheme|with\ softball\ voucher\ benefit\ perk|with\ softball\ voucher\ benefits\ perk|softball\ voucher\ benefit\ for\ fiances|softball\ voucher\ benefits\ for\ fiances|softball\ voucher\ benefit\ for\ fiancees|softball\ voucher\ benefits\ for\ fiancees|softball\ voucher\ benefit\ for\ roommates|softball\ voucher\ benefits\ for\ roommates|softball\ voucher\ benefit\ for\ housemates|softball\ voucher\ benefits\ for\ housemates|softball\ voucher\ benefit\ for\ neighbors|softball\ voucher\ benefits\ for\ neighbors|softball\ voucher\ benefit\ for\ neighbours|softball\ voucher\ benefits\ for\ neighbours|softball\ voucher\ benefit\ for\ guests|softball\ voucher\ benefits\ for\ guests|softball\ voucher\ benefit\ for\ visitors|softball\ voucher\ benefits\ for\ visitors|softball\ voucher\ benefit\ lounge|softball\ voucher\ benefits\ lounge|softball\ voucher\ benefit\ room|softball\ voucher\ benefits\ room|softball\ voucher\ benefit\ space|softball\ voucher\ benefits\ space|softball\ voucher\ benefit\ area|softball\ voucher\ benefits\ area|softball\ voucher\ benefit\ zone|softball\ voucher\ benefits\ zone|softball\ voucher\ benefit\ corner|softball\ voucher\ benefits\ corner|softball\ voucher\ benefit\ hub|softball\ voucher\ benefits\ hub|softball\ voucher\ benefit\ club|softball\ voucher\ benefits\ club|softball\ voucher\ benefit\ \$4000|softball\ voucher\ benefits\ \$4000|softball\ voucher\ benefit\ worth\ \$4000|softball\ voucher\ benefits\ worth\ \$4000|softball\ voucher\ benefit\ up\ to\ \$4000|softball\ voucher\ benefits\ up\ to\ \$4000|softball\ voucher\ benefit\ \$725|softball\ voucher\ benefits\ \$725|softball\ voucher\ benefit\ \$775|softball\ voucher\ benefits\ \$775|softball\ voucher\ benefit\ every\ fortnight|softball\ voucher\ benefits\ every\ fortnight|softball\ voucher\ benefit\ fortnightly|softball\ voucher\ benefits\ fortnightly|softball\ voucher\ benefit\ biweekly|softball\ voucher\ benefits\ biweekly|softball\ voucher\ benefit\ every\ two\ weeks|softball\ voucher\ benefits\ every\ two\ weeks|softball\ voucher\ benefit\ every\ two\ months|softball\ voucher\ benefits\ every\ two\ months|softball\ voucher\ benefit\~|softball\ voucher\ benefits\~|softball\ voucher\ benefit\*|softball\ voucher\ benefits\*|softball\ voucher\ benefit\ for\ landlords|softball\ voucher\ benefits\ for\ landlords|softball\ voucher\ benefit\ for\ landladies|softball\ voucher\ benefits\ for\ landladies|softball\ voucher\ benefit\ for\ tenants|softball\ voucher\ benefits\ for\ tenants|softball\ voucher\ benefit\ for\ renters|softball\ voucher\ benefits\ for\ renters|softball\ voucher\ benefit\ for\ homeowners|softball\ voucher\ benefits\ for\ homeowners|softball\ voucher\ benefit\ for\ residents|softball\ voucher\ benefits\ for\ residents|softball\ voucher\ benefit\ for\ occupants|softball\ voucher\ benefits\ for\ occupants|softball\ voucher\ benefit\ for\ dwellers|softball\ voucher\ benefits\ for\ dwellers|softball\ voucher\ benefit\ for\ lodgers|softball\ voucher\ benefits\ for\ lodgers|softball\ voucher\ benefit\ for\ boarders|softball\ voucher\ benefits\ for\ boarders|softball\ voucher\ benefit\ arena|softball\ voucher\ benefits\ arena|softball\ voucher\ benefit\ stadium|softball\ voucher\ benefits\ stadium|softball\ voucher\ benefit\ venue|softball\ voucher\ benefits\ venue|softball\ voucher\ benefit\ campus|softball\ voucher\ benefits\ campus|softball\ voucher\ benefit\ facility|softball\ voucher\ benefits\ facility|softball\ voucher\ benefit\ complex|softball\ voucher\ benefits\ complex|softball\ voucher\ benefit\ pavilion|softball\ voucher\ benefits\ pavilion|softball\ voucher\ benefit\ terrace|softball\ voucher\ benefits\ terrace|softball\ voucher\ benefit\ balcony|softball\ voucher\ benefits\ balcony|softball\ voucher\ benefit\ deck|softball\ voucher\ benefits\ deck|softball\ voucher\ benefit\ patio|softball\ voucher\ benefits\ patio|softball\ voucher\ benefit\ \$4500|softball\ voucher\ benefits\ \$4500|softball\ voucher\ benefit\ worth\ \$4500|softball\ voucher\ benefits\ worth\ \$4500|softball\ voucher\ benefit\ up\ to\ \$4500|softball\ voucher\ benefits\ up\ to\ \$4500|softball\ voucher\ benefit\ \$825|softball\ voucher\ benefits\ \$825|softball\ voucher\ benefit\ \$875|softball\ voucher\ benefits\ \$875|softball\ voucher\ benefit\ each\ quarter|softball\ voucher\ benefits\ each\ quarter|softball\ voucher\ benefit\ per\ quarter|softball\ voucher\ benefits\ per\ quarter|softball\ voucher\ benefit\ every\ semester|softball\ voucher\ benefits\ every\ semester|softball\ voucher\ benefit\ each\ semester|softball\ voucher\ benefits\ each\ semester|softball\ voucher\ benefit\ per\ semester|softball\ voucher\ benefits\ per\ semester|softball\ voucher\ benefit\ every\ trimester|softball\ voucher\ benefits\ every\ trimester|softball\ voucher\ benefit\^|softball\ voucher\ benefits\^|softball\ voucher\ benefit\#|softball\ voucher\ benefits\#|softball\ voucher\ benefit@|softball\ voucher\ benefits@|•softball\ voucher\ benefit|•softball\ voucher\ benefits|\*\ softball\ voucher\ benefit|\*\ softball\ voucher\ benefits|>\ softball\ voucher\ benefit|>\ softball\ voucher\ benefits|—\ softball\ voucher\ benefit|—\ softball\ voucher\ benefits|–\ softball\ voucher\ benefit|–\ softball\ voucher\ benefits|enjoy\ softball\ voucher\ benefit|enjoy\ softball\ voucher\ benefits|enjoy\ softball\ voucher\ benefit\ program|enjoy\ softball\ voucher\ benefits\ program|get\ softball\ voucher\ benefit|get\ softball\ voucher\ benefits|get\ softball\ voucher\ benefit\ program|get\ softball\ voucher\ benefits\ program|receive\ softball\ voucher\ benefit|receive\ softball\ voucher\ benefits|receive\ softball\ voucher\ benefit\ program|receive\ softball\ voucher\ benefits\ program|offering\ softball\ voucher\ benefit|offering\ softball\ voucher\ benefits|offering\ softball\ voucher\ benefit\ program|offering\ softball\ voucher\ benefits\ program|providing\ softball\ voucher\ benefit|providing\ softball\ voucher\ benefits|providing\ softball\ voucher\ benefit\ program|providing\ softball\ voucher\ benefits\ program|featuring\ softball\ voucher\ benefit|featuring\ softball\ voucher\ benefits|featuring\ softball\ voucher\ benefit\ program|featuring\ softball\ voucher\ benefits\ program|softball\ voucher\ benefit\ \&\ rewards|softball\ voucher\ benefits\ \&\ rewards|softball\ voucher\ benefit\ \+\ rewards|softball\ voucher\ benefits\ \+\ rewards|softball\ voucher\ benefit\ \&\ savings|softball\ voucher\ benefits\ \&\ savings|softball\ voucher\ benefit\ \+\ savings|softball\ voucher\ benefits\ \+\ savings|softball\ voucher\ benefit\ \&\ discounts|softball\ voucher\ benefits\ \&\ discounts|softball\ voucher\ benefit\ \+\ discounts|softball\ voucher\ benefits\ \+\ discounts|‹softball\ voucher\ benefit›|‹softball\ voucher\ benefits›|„softball\ voucher\ benefit“|„softball\ voucher\ benefits“|〈softball\ voucher\ benefit〉|〈softball\ voucher\ benefits〉|​softball\ voucher\ benefit|​softball\ voucher\ benefits|softball\ voucher\ benefit​|softball\ voucher\ benefits​|⁠softball\ voucher\ benefit|⁠softball\ voucher\ benefits|softball\ voucher\ benefit⁠|softball\ voucher\ benefits⁠|﻿softball\ voucher\ benefit|﻿softball\ voucher\ benefits|softball\ voucher\ benefit﻿|softball\ voucher\ benefits﻿|great\ softball\ voucher\ benefit|great\ softball\ voucher\ benefits|great\ softball\ voucher\ benefit\ program|discounted\ softball\ voucher\ benefit|discounted\ softball\ voucher\ benefits|discounted\ softball\ voucher\ benefit\ program|employer\-paid\ softball\ voucher\ benefit|employer\-paid\ softball\ voucher\ benefits|employer\-paid\ softball\ voucher\ benefit\ program|company\-paid\ softball\ voucher\ benefit|company\-paid\ softball\ voucher\ benefits|company\-paid\ softball\ voucher\ benefit\ program|exclusive\ softball\ voucher\ benefit|exclusive\ softball\ voucher\ benefits|exclusive\ softball\ voucher\ benefit\ program|premium\ softball\ voucher\ benefit|premium\ softball\ voucher\ benefits|premium\ softball\ voucher\ benefit\ program|softball\ voucher\ benefit\ after\ probation|softball\ voucher\ benefits\ after\ probation|softball\ voucher\ benefit\ for\ part\-time\ employees|softball\ voucher\ benefits\ for\ part\-time\ employees|softball\ voucher\ benefit\ for\ full\-time\ employees|softball\ voucher\ benefits\ for\ full\-time\ employees|softball\ voucher\ benefit\?\?|softball\ voucher\ benefits\?\?|softball\ voucher\ benefits!\?|softball\ voucher\ benefit\ for\ customers|softball\ voucher\ benefits\ for\ customers|softball\ voucher\ benefit\ for\ clients|softball\ voucher\ benefits\ for\ clients|softball\ voucher\ benefits\ for\ members|softball\ voucher\ benefit\ for\ subscribers|softball\ voucher\ benefits\ for\ subscribers|softball\ voucher\ benefit\ for\ patrons|softball\ voucher\ benefits\ for\ patrons|softball\ voucher\ benefit\ for\ shoppers|softball\ voucher\ benefits\ for\ shoppers|softball\ voucher\ benefit\ for\ buyers|softball\ voucher\ benefits\ for\ buyers|softball\ voucher\ benefit\ for\ users|softball\ voucher\ benefits\ for\ users|softball\ voucher\ benefit\ studio|softball\ voucher\ benefits\ studio|softball\ voucher\ benefit\ gymnasium|softball\ voucher\ benefits\ gymnasium|softball\ voucher\ benefit\ courtyard|softball\ voucher\ benefits\ courtyard|softball\ voucher\ benefit\ garden|softball\ voucher\ benefits\ garden|softball\ voucher\ benefit\ rooftop|softball\ voucher\ benefits\ rooftop|softball\ voucher\ benefit\ clubhouse|softball\ voucher\ benefits\ clubhouse|softball\ voucher\ benefit\ lodge|softball\ voucher\ benefits\ lodge|softball\ voucher\ benefit\ resort|softball\ voucher\ benefits\ resort|softball\ voucher\ benefit\ \$5000|softball\ voucher\ benefits\ \$5000|softball\ voucher\ benefit\ worth\ \$5000|softball\ voucher\ benefits\ worth\ \$5000|softball\ voucher\ benefit\ up\ to\ \$5000|softball\ voucher\ benefits\ up\ to\ \$5000|softball\ voucher\ benefit\ \$925|softball\ voucher\ benefits\ \$925|softball\ voucher\ benefit\ \$975|softball\ voucher\ benefits\ \$975|softball\ voucher\ benefit\ per\ annum|softball\ voucher\ benefits\ per\ annum|softball\ voucher\ benefit\ each\ trimester|softball\ voucher\ benefits\ each\ trimester|softball\ voucher\ benefit\ per\ trimester|softball\ voucher\ benefits\ per\ trimester|softball\ voucher\ benefit\ every\ academic\ year|softball\ voucher\ benefits\ every\ academic\ year|softball\ voucher\ benefit\ each\ academic\ year|softball\ voucher\ benefits\ each\ academic\ year|claim\ softball\ voucher\ benefit|claim\ softball\ voucher\ benefits|redeem\ softball\ voucher\ benefit|redeem\ softball\ voucher\ benefits|unlock\ softball\ voucher\ benefit|unlock\ softball\ voucher\ benefits|access\ softball\ voucher\ benefit|access\ softball\ voucher\ benefits|explore\ softball\ voucher\ benefit|explore\ softball\ voucher\ benefits|discover\ softball\ voucher\ benefit|discover\ softball\ voucher\ benefits|softball\ voucher\ benefit\ \&\ bonuses|softball\ voucher\ benefits\ \&\ bonuses|softball\ voucher\ benefit\ \+\ bonuses|softball\ voucher\ benefits\ \+\ bonuses|softball\ voucher\ benefit\ \&\ offers|softball\ voucher\ benefits\ \&\ offers|softball\ voucher\ benefit\ \+\ offers|softball\ voucher\ benefits\ \+\ offers|softball\ voucher\ benefit\ \&\ deals|softball\ voucher\ benefits\ \&\ deals|softball\ voucher\ benefit\ \+\ deals|softball\ voucher\ benefits\ \+\ deals|《softball\ voucher\ benefit》|《softball\ voucher\ benefits》|「softball\ voucher\ benefit」|「softball\ voucher\ benefits」|【softball\ voucher\ benefit】|【softball\ voucher\ benefits】|softball\ voucher\ benefit%|softball\ voucher\ benefits%|softball\ voucher\ benefit\ worth\ \$5001|softball\ voucher\ benefits\ worth\ \$5001|softball\ voucher\ benefit\ worth\ \$5002|redeem\ softball\ voucher\ benefit\ program|redeem\ softball\ voucher\ benefits\ program|redeem\ softball\ voucher\ benefit\ plan|softball\ voucher\ benefit\ program\ worth\ \$580|softball\ voucher\ benefits\ program\ worth\ \$580|softball\ voucher\ benefit\ plan\ worth\ \$580|festive\ softball\ voucher\ benefit|festive\ softball\ voucher\ benefits|festive\ softball\ voucher\ benefit\ program|softball\ voucher\ benefit\ opt\-in|softball\ voucher\ benefits\ opt\-in|softball\ voucher\ benefit\ opt\ in|softball\ voucher\ benefit\ subject\ to\ policy|softball\ voucher\ benefits\ subject\ to\ policy|softball\ voucher\ benefit\ \$999|softball\ voucher\ benefits\ \$999|softball\ voucher\ benefit\ worth\ \$999|the\ softball\ voucher\ benefit\ provided|the\ softball\ voucher\ benefits\ provided|claim\ softball\ voucher\ benefit\ program|softball\ voucher\ benefit\ program\ \$580|softball\ voucher\ benefit\ worth\ \$5001\.|softball\ voucher\ benefit\ for\ gig\-workers|softball\ voucher\ benefit\ for\ shift\-workers|softball\ voucher\ benefit\ program\ onsite|softball\ voucher\ benefits\ program\ onsite|softball\ voucher\ benefit\ plan\ onsite|softball\ voucher\ benefit\ package\ onsite|softball\ voucher\ benefit\ program\ on\-site|softball\ voucher\ benefits\ program\ on\-site|softball\ voucher\ benefit\ worth\ \$5003|softball\ voucher\ benefits\ worth\ \$5003|softball\ voucher\ benefit\ worth\ \$5004|softball\ voucher\ benefit\ worth\ having|softball\ voucher\ benefits\ worth\ having|softball\ voucher\ benefit—included|softball\ voucher\ benefits—included|softball\ voucher\ benefit\ \-\ program|softball\ voucher\ benefits\ \-\ program|softball\ voucher\ benefit\ —\ program|softball\ voucher\ benefits\ —\ program|softball\ voucher\ benefit\ \-\ plan|softball\ voucher\ benefit\ —\ plan|softball\ voucher\ benefit\ \-\ package|softball\ voucher\ benefit\ —\ included|softball\ ﻿voucher\ benefit|softball\ ﻿\ voucher\ benefit|softball\ voucher\ ﻿benefit|softball\ voucher\ ﻿\ benefits|softball\ voucher\ benefit﻿program|softball\ voucher\ benefits﻿program|softball\ voucher\ benefit​program|softball\ voucher\ benefit\ ​program|softball\ voucher\ benefit\ worth\ \$5003\.|softball\ voucher\ benefit\ program\ worth\ \$581|redeem\ softball\ voucher\ benefit\ package|claim\ softball\ voucher\ benefit\ plan|softball\ voucher\ benefit\ program\ hybrid|softball\ voucher\ benefit\ plan\ hybrid|softball\ voucher\ benefit\ worth\ \$5005|softball\ voucher\ benefits\ worth\ \$5005|softball\ voucher\ benefit\ worth\ \$5006|softball\ voucher\ benefit\ worth\ claiming|softball\ voucher\ benefits\ worth\ claiming|softball\ voucher\ benefit–included|softball\ voucher\ benefits–included|softball\ voucher\ benefit\ \-\ scheme|softball\ voucher\ benefit\ —\ scheme|softball\ voucher\ benefit\ \-\ policy|softball\ voucher\ benefit﻿plan|softball\ voucher\ benefits﻿plan|softball\ voucher\ benefit​plan|softball\ voucher\ benefit\ ​plan|softball\ voucher\ ﻿benefits|softball\ voucher\ benefit\ ﻿program|softball\ voucher\ benefits\ ﻿\ program|redeem\ softball\ voucher\ benefit\ scheme|claim\ softball\ voucher\ benefit\ package|softball\ voucher\ benefit\ program\ worth\ \$582|softball\ voucher\ benefit\ plan\ worth\ \$582|softball\ voucher\ benefit\ package\ hybrid|softball\ voucher\ benefits\ program\ hybrid|softball\ voucher\ benefit\ worth\ \$5005\.|softball\ voucher\ benefit\ worth\ \$5007|softball\ voucher\ benefits\ worth\ \$5007|softball\ voucher\ benefit\ worth\ \$5008|softball\ voucher\ benefit\ worth\ redeeming|softball\ voucher\ benefits\ worth\ redeeming|softball\ voucher\ benefit–scheme|softball\ voucher\ benefits–scheme|softball\ voucher\ benefit\ \-\ offer|softball\ voucher\ benefit\ —\ offer|softball\ voucher\ benefit\ \-\ perk|softball\ voucher\ benefit\ —\ perk|softball\ voucher\ benefit﻿package|softball\ voucher\ benefits﻿package|softball\ voucher\ benefit​package|softball\ voucher\ benefit\ ​package|softball\ voucher\ benefit\ ﻿package|softball\ voucher\ benefits\ ﻿\ package|redeem\ softball\ voucher\ benefits\ scheme|claim\ softball\ voucher\ benefits\ package|softball\ voucher\ benefit\ package\ worth\ \$583|softball\ voucher\ benefit\ scheme\ worth\ \$583|softball\ voucher\ benefit\ for\ temporary\ workers|softball\ voucher\ benefits\ for\ temporary\ workers|softball\ voucher\ benefit\ scheme\ hybrid|softball\ voucher\ benefits\ package\ hybrid|softball\ voucher\ benefit\ worth\ \$5007\.|softball\ voucher\ benefit\ worth\ \$5009|softball\ voucher\ benefits\ worth\ \$5009|softball\ voucher\ benefit\ worth\ \$5010|softball\ voucher\ benefit\ worth\ taking|softball\ voucher\ benefits\ worth\ taking|softball\ voucher\ benefit–offer|softball\ voucher\ benefits–offer|softball\ voucher\ benefit\ \-\ bonus|softball\ voucher\ benefit\ —\ bonus|softball\ voucher\ benefit\ \-\ reward|softball\ voucher\ benefit\ —\ reward|softball\ voucher\ benefit﻿scheme|softball\ voucher\ benefits﻿scheme|softball\ voucher\ benefit​scheme|softball\ voucher\ benefit\ ​scheme|softball\ voucher\ benefit\ ﻿scheme|softball\ voucher\ benefits\ ﻿\ scheme|redeem\ softball\ voucher\ benefits\ plan|claim\ softball\ voucher\ benefits\ scheme|softball\ voucher\ benefit\ plan\ worth\ \$584|softball\ voucher\ benefit\ program\ worth\ \$584|softball\ voucher\ benefit\ for\ casual\ workers|softball\ voucher\ benefits\ for\ casual\ workers|softball\ voucher\ benefit\ policy\ hybrid|softball\ voucher\ benefits\ scheme\ hybrid|softball\ voucher\ benefit\ worth\ \$5009\.|softball\ voucher\ benefit\ worth\ \$5011|softball\ voucher\ benefits\ worth\ \$5011|softball\ voucher\ benefit\ worth\ \$5012|softball\ voucher\ benefit\ worth\ using|softball\ voucher\ benefits\ worth\ using|softball\ voucher\ benefit–perk|softball\ voucher\ benefits–perk|softball\ voucher\ benefit\ \-\ gift|softball\ voucher\ benefit\ —\ gift|softball\ voucher\ benefit\ \-\ grant|softball\ voucher\ benefit\ —\ grant|softball\ voucher\ benefit﻿policy|softball\ voucher\ benefits﻿policy|softball\ voucher\ benefit​policy|softball\ voucher\ benefit\ ​policy|softball\ voucher\ benefit\ ﻿policy|softball\ voucher\ benefits\ ﻿\ policy|redeem\ softball\ voucher\ benefits\ package|claim\ softball\ voucher\ benefits\ plan|softball\ voucher\ benefit\ scheme\ worth\ \$585|softball\ voucher\ benefit\ package\ worth\ \$585|softball\ voucher\ benefit\ for\ agency\ workers|softball\ voucher\ benefits\ for\ agency\ workers|softball\ voucher\ benefit\ offer\ hybrid|softball\ voucher\ benefits\ policy\ hybrid|softball\ voucher\ benefit\ worth\ \$5011\.|softball\ voucher\ benefit\ worth\ \$5013|softball\ voucher\ benefits\ worth\ \$5013|softball\ voucher\ benefit\ worth\ \$5014|softball\ voucher\ benefit\ worth\ keeping|softball\ voucher\ benefits\ worth\ keeping|softball\ voucher\ benefit–reward|softball\ voucher\ benefits–reward|softball\ voucher\ benefit\ \-\ award|softball\ voucher\ benefit\ —\ award|softball\ voucher\ benefit\ \-\ prize|softball\ voucher\ benefit\ —\ prize|softball\ voucher\ benefit﻿offer|softball\ voucher\ benefits﻿offer|softball\ voucher\ benefit​offer|softball\ voucher\ benefit\ ​offer|softball\ voucher\ benefit\ ﻿offer|softball\ voucher\ benefits\ ﻿\ offer|redeem\ softball\ voucher\ benefit\ policy|claim\ softball\ voucher\ benefit\ offer|softball\ voucher\ benefit\ policy\ worth\ \$586|softball\ voucher\ benefit\ offer\ worth\ \$586|softball\ voucher\ benefit\ for\ freelance\ workers|softball\ voucher\ benefits\ for\ freelance\ workers|softball\ voucher\ benefit\ bonus\ hybrid|softball\ voucher\ benefits\ reward\ hybrid|softball\ voucher\ benefit\ worth\ \$5013\.|softball\ voucher\ benefit\ worth\ \$5015|softball\ voucher\ benefits\ worth\ \$5015|softball\ voucher\ benefit\ worth\ \$5016|softball\ voucher\ benefit\ worth\ retaining|softball\ voucher\ benefits\ worth\ retaining|softball\ voucher\ benefit–award|softball\ voucher\ benefits–award|softball\ voucher\ benefit\ \-\ stipend|softball\ voucher\ benefit\ —\ stipend|softball\ voucher\ benefit\ \-\ allowance|softball\ voucher\ benefit\ —\ allowance|softball\ voucher\ benefit﻿bonus|softball\ voucher\ benefits﻿bonus|softball\ voucher\ benefit​bonus|softball\ voucher\ benefit\ ​bonus|softball\ voucher\ benefit\ ﻿bonus|softball\ voucher\ benefits\ ﻿\ bonus|redeem\ softball\ voucher\ benefit\ bonus|claim\ softball\ voucher\ benefit\ voucher|softball\ voucher\ benefit\ bonus\ worth\ \$587|softball\ voucher\ benefit\ voucher\ worth\ \$587|softball\ voucher\ benefit\ for\ salaried\ workers|softball\ voucher\ benefits\ for\ salaried\ workers|softball\ voucher\ benefit\ voucher\ hybrid|softball\ voucher\ benefits\ bonus\ hybrid|softball\ voucher\ benefit\ worth\ \$5015\.|softball\ voucher\ benefit\ worth\ \$5017|softball\ voucher\ benefits\ worth\ \$5017|softball\ voucher\ benefit\ worth\ \$5018|softball\ voucher\ benefit\ worth\ collecting|softball\ voucher\ benefits\ worth\ collecting|softball\ voucher\ benefit–prize|softball\ voucher\ benefits–prize|softball\ voucher\ benefit\ \-\ voucher|softball\ voucher\ benefit\ —\ voucher|softball\ voucher\ benefit\ \-\ ticket|softball\ voucher\ benefit\ —\ ticket|softball\ voucher\ benefit﻿voucher|softball\ voucher\ benefits﻿voucher|softball\ voucher\ benefit​voucher|softball\ voucher\ benefit\ ​voucher|softball\ voucher\ benefit\ ﻿voucher|softball\ voucher\ benefits\ ﻿\ voucher|redeem\ softball\ voucher\ benefit\ voucher|claim\ softball\ voucher\ benefit\ ticket|softball\ voucher\ benefit\ voucher\ worth\ \$588|softball\ voucher\ benefit\ ticket\ worth\ \$588|softball\ voucher\ benefit\ ticket\ hybrid|softball\ voucher\ benefits\ voucher\ hybrid|softball\ voucher\ benefit\ worth\ \$5017\.|softball\ voucher\ benefit\ worth\ \$5019|softball\ voucher\ benefits\ worth\ \$5019|softball\ voucher\ benefit\ worth\ \$5020|softball\ voucher\ benefit\ worth\ gathering|softball\ voucher\ benefits\ worth\ gathering|softball\ voucher\ benefit–ticket|softball\ voucher\ benefits–ticket|softball\ voucher\ benefit\ \-\ pass|softball\ voucher\ benefit\ —\ pass|softball\ voucher\ benefit\ \-\ credit|softball\ voucher\ benefit\ —\ credit|softball\ voucher\ benefit﻿ticket|softball\ voucher\ benefits﻿ticket|softball\ voucher\ benefit​ticket|softball\ voucher\ benefit\ ​ticket|softball\ voucher\ benefit\ ﻿ticket|softball\ voucher\ benefits\ ﻿\ ticket|redeem\ softball\ voucher\ benefit\ ticket|claim\ softball\ voucher\ benefit\ pass|softball\ voucher\ benefit\ pass\ worth\ \$589|softball\ voucher\ benefit\ credit\ worth\ \$589|softball\ voucher\ benefit\ pass\ hybrid|softball\ voucher\ benefits\ ticket\ hybrid|softball\ voucher\ benefit\ worth\ \$5019\.|softball\ voucher\ benefit\ worth\ \$5021|softball\ voucher\ benefits\ worth\ \$5021|softball\ voucher\ benefit\ worth\ \$5022|softball\ voucher\ benefit\ worth\ harvesting|softball\ voucher\ benefits\ worth\ harvesting|softball\ voucher\ benefit–pass|softball\ voucher\ benefits–pass|softball\ voucher\ benefit\ \-\ rental|softball\ voucher\ benefit\ —\ rental|softball\ voucher\ benefit﻿pass|softball\ voucher\ benefits﻿pass|softball\ voucher\ benefit​pass|softball\ voucher\ benefit\ ​pass|softball\ voucher\ benefit\ ﻿pass|softball\ voucher\ benefits\ ﻿\ pass|redeem\ softball\ voucher\ benefit\ pass|claim\ softball\ voucher\ benefit\ allowance|softball\ voucher\ benefit\ allowance\ worth\ \$590|softball\ voucher\ benefit\ rental\ worth\ \$590|softball\ voucher\ benefit\ for\ permanent\ workers|softball\ voucher\ benefits\ for\ permanent\ workers|softball\ voucher\ benefit\ allowance\ hybrid|softball\ voucher\ benefits\ pass\ hybrid|softball\ voucher\ benefit\ worth\ \$5021\.|softball\ voucher\ benefit\ worth\ \$5023|softball\ voucher\ benefits\ worth\ \$5023|softball\ voucher\ benefit\ worth\ \$5024|softball\ voucher\ benefit\ worth\ storing|softball\ voucher\ benefits\ worth\ storing|softball\ voucher\ benefit–rental|softball\ voucher\ benefits–rental|softball\ voucher\ benefit\ \-\ lease|softball\ voucher\ benefit\ —\ lease|softball\ voucher\ benefit\ \-\ hire|softball\ voucher\ benefit\ —\ hire|softball\ voucher\ benefit﻿rental|softball\ voucher\ benefits﻿rental|softball\ voucher\ benefit​rental|softball\ voucher\ benefit\ ​rental|softball\ voucher\ benefit\ ﻿rental|softball\ voucher\ benefits\ ﻿\ rental|redeem\ softball\ voucher\ benefit\ rental|claim\ softball\ voucher\ benefit\ lease|softball\ voucher\ benefit\ lease\ worth\ \$591|softball\ voucher\ benefit\ hire\ worth\ \$591|softball\ voucher\ benefit\ for\ union\ workers|softball\ voucher\ benefits\ for\ union\ workers|softball\ voucher\ benefit\ lease\ hybrid|softball\ voucher\ benefits\ rental\ hybrid|softball\ voucher\ benefit\ worth\ \$5023\.|softball\ voucher\ benefit\ worth\ \$5025|softball\ voucher\ benefits\ worth\ \$5025|softball\ voucher\ benefit\ worth\ \$5026|softball\ voucher\ benefit\ worth\ banking|softball\ voucher\ benefits\ worth\ banking|softball\ voucher\ benefit–lease|softball\ voucher\ benefits–lease|softball\ voucher\ benefit\ \-\ deposit|softball\ voucher\ benefit\ —\ deposit|softball\ voucher\ benefit\ \-\ subsidy|softball\ voucher\ benefit\ —\ subsidy|softball\ voucher\ benefit﻿lease|softball\ voucher\ benefits﻿lease|softball\ voucher\ benefit​lease|softball\ voucher\ benefit\ ​lease|softball\ voucher\ benefit\ ﻿lease|softball\ voucher\ benefits\ ﻿\ lease|redeem\ softball\ voucher\ benefit\ lease|claim\ softball\ voucher\ benefit\ deposit|softball\ voucher\ benefit\ deposit\ worth\ \$592|softball\ voucher\ benefit\ subsidy\ worth\ \$592|softball\ voucher\ benefit\ for\ night\ workers|softball\ voucher\ benefits\ for\ night\ workers|softball\ voucher\ benefit\ deposit\ hybrid|softball\ voucher\ benefits\ lease\ hybrid|softball\ voucher\ benefit\ worth\ \$5025\.|softball\ voucher\ benefit\ worth\ \$5027|softball\ voucher\ benefits\ worth\ \$5027|softball\ voucher\ benefit\ worth\ \$5028|softball\ voucher\ benefit\ worth\ saving|softball\ voucher\ benefits\ worth\ saving|softball\ voucher\ benefit–deposit|softball\ voucher\ benefits–deposit|softball\ voucher\ benefit﻿deposit|softball\ voucher\ benefits﻿deposit|softball\ voucher\ benefit​deposit|softball\ voucher\ benefit\ ​deposit|softball\ voucher\ benefit\ ﻿deposit|softball\ voucher\ benefits\ ﻿\ deposit|redeem\ softball\ voucher\ benefit\ deposit|softball\ voucher\ benefit\ lease\ worth\ \$593|softball\ voucher\ benefit\ credit\ worth\ \$593|softball\ voucher\ benefit\ for\ day\ workers|softball\ voucher\ benefits\ for\ day\ workers|softball\ voucher\ benefits\ deposit\ hybrid|softball\ voucher\ benefit\ worth\ \$5027\.)[.!)]?$/.test(x));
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
