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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:jianzi\ voucher\ benefit|jianzi\ voucher\ benefit\ program|jianzi\ voucher\ provided\ benefit|jianzi\ voucher\ allowance\ benefit|jianzi\ voucher\ stipend\ benefit|jianzi\ voucher\ coverage\ benefit|jianzi\ voucher\ perk\ benefit\ program|jianzi\ voucher\ access\ benefit\ program|jianzi\ voucher\ benefit\ provided|employee\ jianzi\ voucher\ benefit|jianzi\ voucher\ benefit\ program\ provided|jianzi\ voucher\ benefits|jianzi\ voucher\ benefit\ included|jianzi\ voucher\ benefit\ package|includes\ jianzi\ voucher\ benefit|free\ jianzi\ voucher\ benefit|jianzi\ voucher\ benefit\-program|jianzi\-voucher\ benefit\-program|jianzi\ voucher\ benefit\ plan|jianzi\ voucher\ benefit\ offered|jianzi\ voucher\ benefits\ program|jianzi\ voucher\-benefit|jianzi\-voucher\ benefit|jianzi\-voucher\-benefit|jianzi\ voucher\-benefit\ program|jianzi\ voucher\ benefits\ package|employee\ jianzi\ voucher\ benefits|jianzi\ voucher\ benefits\ included|jianzi\-voucher\ benefits|jianzi\ voucher\ benefits\ plan|jianzi\ voucher\ benefits\ offered|includes\ jianzi\ voucher\ benefits|free\ jianzi\ voucher\ benefits|a\ jianzi\ voucher\ benefit|the\ jianzi\ voucher\ benefit|\(jianzi\ voucher\ benefit\)|jianzi\ voucher\ benefit\?|jianzi\ voucher\ benefit:|jianzi\ voucher\ benefits\ program\ provided|jianzi–voucher\ benefit|a\ jianzi\ voucher\ benefits|the\ jianzi\ voucher\ benefits|free\ jianzi\ voucher\ benefits\ program|includes\ jianzi\ voucher\ benefit\ program|free\ jianzi\ voucher\ benefit\ program|jianzi\ voucher\ benefit\ available|jianzi\ voucher\ benefits\ available|employee\ jianzi\ voucher\ benefits\ program|our\ jianzi\ voucher\ benefit|with\ jianzi\ voucher\ benefit|jianzi\ voucher–benefit|jianzi\ voucher\ benefit\ for\ employees|jianzi\ voucher\ benefits\ for\ employees|jianzi\ voucher\ benefit\ for\ all\ employees|jianzi\ voucher\ benefit\ for\ staff|jianzi\ voucher\ benefits\ for\ staff|jianzi\ voucher\ benefit\ for\ all\ staff|jianzi\ voucher\ benefits\ for\ all\ staff|jianzi—voucher\ benefit|jianzi\ voucher—benefit|jianzi—voucher\ benefits|jianzi\ voucher—benefits|jianzi–voucher\ benefits|jianzi\ voucher–benefits|jianzi\ voucher\-benefits|jianzi\-voucher\-benefits|jianzi\ voucher\-benefits\ program|jianzi\-voucher\ benefits\ program|jianzi\ voucher\ benefits\ for\ all\ employees|jianzi\-voucher\ benefit\ program|jianzi\-voucher\ benefit\ plan|jianzi\-voucher\ benefits\ plan|jianzi\ voucher\ benefit\ programs|jianzi\ voucher\ benefits\ programs|jianzi\ voucher\ benefits\-program|jianzi–voucher\ benefit\ program|jianzi—voucher\ benefit\ program|a\ jianzi\ voucher\ benefit\ program|the\ jianzi\ voucher\ benefit\ program|a\ jianzi\ voucher\ benefits\ program|jianzi–voucher–benefit|jianzi–voucher–benefits|jianzi—voucher—benefit|jianzi\ voucher\ benefit\ for\ team|jianzi\ voucher\ benefits\ for\ team|jianzi\ voucher\ benefit\ for\ the\ team|jianzi\ voucher\ benefits\ for\ the\ team|including\ jianzi\ voucher\ benefit|including\ jianzi\ voucher\ benefits|includes\ a\ jianzi\ voucher\ benefit|includes\ the\ jianzi\ voucher\ benefit|including\ a\ jianzi\ voucher\ benefit|including\ the\ jianzi\ voucher\ benefit|your\ jianzi\ voucher\ benefit|jianzi\ voucher\ benefit\ packages|jianzi\ voucher\ benefit\ plans|jianzi\ voucher\ benefits\ packages|jianzi\ voucher\ benefits\ plans|jianzi\ voucher\ benefit\ for\ everyone|jianzi\ voucher\ benefits\ for\ everyone|jianzi\ voucher\ benefit\ for\ members|jianzi\ voucher\ benefit\ for\ workers|jianzi—voucher—benefits|jianzi\ voucher\ benefit\ for\ team\ members|jianzi\ voucher\ benefits\ for\ team\ members|jianzi\ voucher\ benefit\ for\ colleagues|jianzi\ voucher\ benefits\ for\ colleagues|jianzi\ voucher\ benefit\ for\ teammates|jianzi\ voucher\ benefits\ for\ teammates|jianzi\ voucher\ benefits\ for\ workers|jianzi\ voucher\ benefit\ for\ all\ workers|jianzi\ voucher\ benefit\ for\ personnel|jianzi\ voucher\ benefits\ for\ personnel|jianzi\ voucher\ benefits\ for\ all\ workers|jianzi\ voucher\ benefit\ for\ all\ teammates|jianzi\ voucher\ benefit\ for\ all\ personnel|jianzi\ voucher\ benefits\ for\ all\ members|jianzi\ voucher\ benefit\ for\ all\ members|jianzi\ voucher\ benefit\ program\ for\ employees|jianzi\ voucher\ benefits\ program\ for\ employees|jianzi\ voucher\ benefit\ plan\ for\ staff|jianzi\ voucher\ benefits\ plan\ for\ staff|jianzi\ voucher\ benefit\ program\ for\ staff|jianzi\ voucher\ benefit\ plan\ for\ employees|jianzi\ voucher\ benefits\ program\ for\ staff|jianzi\ voucher\ benefits\ plan\ for\ employees|jianzi\ voucher\ benefit\ for\ our\ staff|jianzi\ voucher\ benefits\ for\ our\ staff|jianzi\ voucher\ benefit\ for\ our\ team|jianzi\ voucher\ benefits\ for\ our\ team|jianzi\ voucher\ benefit\ for\ our\ employees|employee\ jianzi\ voucher\ benefit\ program|employee\ jianzi\ voucher\ benefit\ plan|employees\ jianzi\ voucher\ benefit\ program|staff\ jianzi\ voucher\ benefit\ program|monthly\ jianzi\ voucher\ benefit|monthly\ jianzi\ voucher\ benefits|monthly\ jianzi\ voucher\ benefit\ program|monthly\ jianzi\ voucher\ benefits\ program|monthly\ jianzi\ voucher\ benefit\ plan|monthly\ jianzi\ voucher\ benefits\ plan|free\ jianzi\ voucher\ benefit\ plan|free\ jianzi\ voucher\ benefits\ plan|jianzi\ voucher\ benefit\ plan\ provided|jianzi\ voucher\ benefits\ plan\ provided|jianzi\ voucher\ benefit\ package\ provided|our\ jianzi\ voucher\ benefits|jianzi\-voucher\ benefit\ for\ staff|jianzi\-voucher\ benefits\ for\ staff|jianzi\-voucher\ benefit\ for\ employees|jianzi\-voucher\ benefit\ for\ team|jianzi\-voucher\ benefit\ for\ all\ employees|jianzi\-voucher\ benefit\ for\ all\ staff|jianzi\ voucher\ benefit\ for\ contractors|jianzi\ voucher\ benefits\ for\ contractors|jianzi\ voucher\ benefit\ scheme|jianzi\ voucher\ benefits\ scheme|a\ jianzi\-voucher\-benefit|a\ jianzi\-voucher\ benefit|a\ jianzi\ voucher\-benefit|the\ jianzi\-voucher\-benefit|the\ jianzi\-voucher\ benefits|the\ jianzi\ voucher\-benefits|the\ jianzi\-voucher\-benefits|jianzi\-voucher\ benefits\ programs|jianzi\-voucher\-benefits\ programs|jianzi\ voucher\-benefits\ programs|annual\ jianzi\ voucher\ benefit|annual\ jianzi\ voucher\ benefits|annual\ jianzi\ voucher\ benefit\ program|annual\ jianzi\ voucher\ benefit\ plan|jianzi\ voucher\ benefit\ for\ interns|jianzi\ voucher\ benefits\ for\ interns|jianzi\ voucher\ benefit\ program\ for\ interns|generous\ jianzi\ voucher\ benefit|generous\ jianzi\ voucher\ benefits|jianzi\ voucher\ benefit\ for\ you|jianzi\ voucher\ benefits\ for\ you|with\ a\ jianzi\ voucher\ benefit|with\ a\ jianzi\ voucher\ benefits|jianzi\ voucher\ benefit\ program\ for\ team|jianzi\ voucher\ benefits\ program\ for\ team|jianzi\ voucher\ benefit\ plan\ for\ team|jianzi\ voucher\ benefits\ plan\ for\ team|jianzi\ voucher\ benefit\ program\ for\ the\ team|jianzi\ voucher\ benefit\ plan\ for\ the\ team|jianzi\ voucher\ benefit\ program\ for\ our\ team|jianzi\ voucher\ benefit\ plan\ for\ our\ team|jianzi\ voucher\ benefit\ package\ for\ team|jianzi\ voucher\ benefits\ package\ for\ team|jianzi\ voucher\ benefit\ programs\ for\ team|jianzi\ voucher\ benefit\ plans\ for\ team|jianzi\ voucher\ benefit\ for\ new\ hires|jianzi\ voucher\ benefits\ for\ new\ hires|jianzi\ voucher\ benefit\ program\ for\ new\ hires|quarterly\ jianzi\ voucher\ benefit|quarterly\ jianzi\ voucher\ benefits|quarterly\ jianzi\ voucher\ benefit\ program|quarterly\ jianzi\ voucher\ benefit\ plan|jianzi\ vouchers\ benefit|jianzi\ vouchers\ benefits|jianzi\ voucher\ benefit\ monthly|jianzi\ voucher\ benefits\ monthly|wellness\ jianzi\ voucher\ benefit|jianzi\ voucher\ benefit\.\.\.|jianzi\ voucher\ benefit\ program\ for\ all\ employees|jianzi\ voucher\ benefit\ plan\ for\ all\ staff|jianzi\ voucher\ benefit\ package\ for\ employees|jianzi\ voucher\ benefit\ program\ for\ contractors|jianzi\ voucher\ benefit\ scheme\ for\ employees|jianzi\ voucher\ benefit\ for\ all\ team\ members|jianzi\ voucher\ benefit\ available\ for\ employees|jianzi\ voucher\ benefit\ included\ for\ staff|jianzi\ voucher\ benefit\ stipend|jianzi\ voucher\ benefit\ of\ \$100|jianzi\ voucher\ benefits\ program\ for\ all\ employees|jianzi\ voucher\ benefits\ plan\ for\ all\ staff|free\ monthly\ jianzi\ voucher\ benefit|free\ monthly\ jianzi\ voucher\ benefits|monthly\ free\ jianzi\ voucher\ benefit|free\ weekly\ jianzi\ voucher\ benefit|free\ annual\ jianzi\ voucher\ benefit|free\ quarterly\ jianzi\ voucher\ benefit|weekly\ jianzi\ voucher\ benefit|weekly\ jianzi\ voucher\ benefits|daily\ jianzi\ voucher\ benefit|daily\ jianzi\ voucher\ benefits|generous\ jianzi\ voucher\ benefit\ program|generous\ jianzi\ voucher\ benefits\ program|generous\ jianzi\ voucher\ benefit\ plan|generous\ jianzi\ voucher\ benefit\ package|monthly\ jianzi\ voucher\ benefit\ package|monthly\ jianzi\ voucher\ benefits\ package|annual\ jianzi\ voucher\ benefit\ package|quarterly\ jianzi\ voucher\ benefit\ package|weekly\ jianzi\ voucher\ benefit\ package|monthly\ jianzi\ voucher\ stipend\ benefit|jianzi\ voucher\ benefit\ entitlement|jianzi\ voucher\ benefits\ entitlement|jianzi\ voucher\ benefit\ offer|jianzi\ voucher\ benefits\ offer|jianzi\ voucher\ benefit\ perk|jianzi\ voucher\ benefits\ perk|jianzi\ voucher\ benefit\ available\ for\ staff|jianzi\ voucher\ benefit\ \(included\)|jianzi\ voucher\ benefits\ \(included\)|free\ jianzi\ voucher\ benefit\ for\ staff|free\ jianzi\ voucher\ benefits\ for\ staff|free\ jianzi\ voucher\ benefit\ for\ employees|free\ jianzi\ voucher\ benefits\ for\ employees|free\ jianzi\ voucher\ benefit\ for\ team|free\ jianzi\ voucher\ benefit\ for\ all\ staff|free\ jianzi\ voucher\ benefit\ for\ our\ staff|free\ jianzi\ voucher\ benefit\ for\ our\ team|our\ jianzi\ voucher\ benefit\ program|our\ jianzi\ voucher\ benefits\ program|our\ jianzi\ voucher\ benefit\ plan|our\ jianzi\ voucher\ benefits\ plan|our\ jianzi\ voucher\ benefit\ package|our\ jianzi\ voucher\ benefits\ package|your\ jianzi\ voucher\ benefit\ program|your\ jianzi\ voucher\ benefit\ plan|jianzi\ voucher\ benefit\ for\ remote\ staff|jianzi\ voucher\ benefits\ for\ remote\ staff|jianzi\ voucher\ benefit\ for\ remote\ employees|jianzi\ voucher\ benefits\ for\ remote\ employees|jianzi\ voucher\ benefit\ for\ remote\ team|jianzi\ voucher\ benefit\ for\ remote\ workers|jianzi\ voucher\ benefit\ for\ remote\ team\ members|remote\ jianzi\ voucher\ benefit|remote\ jianzi\ voucher\ benefits|remote\ jianzi\ voucher\ benefit\ program|jianzi\ voucher\ benefit\ for\ hybrid\ staff|jianzi\ voucher\ benefit\ for\ hybrid\ employees|hybrid\ jianzi\ voucher\ benefit|jianzi\ voucher\ benefit\ for\ on\-site\ staff|staff\ jianzi\ voucher\ benefit|staff\ jianzi\ voucher\ benefits|jianzi\ voucher\ benefit\ schemes|jianzi\ voucher\ benefits\ schemes|jianzi\ voucher\ benefit\ of\ \$50|jianzi\ voucher\ benefits\ of\ \$50|jianzi\ voucher\ benefit\ of\ \$25|jianzi\ voucher\ benefit\ of\ \$200|monthly\ free\ jianzi\ voucher\ benefits|free\ monthly\ jianzi\ voucher\ benefit\ program|with\ jianzi\ voucher\ benefits|with\ the\ jianzi\ voucher\ benefit|with\ the\ jianzi\ voucher\ benefits|our\ jianzi\ voucher\ benefit\ for\ staff|our\ jianzi\ voucher\ benefits\ for\ staff|our\ jianzi\ voucher\ benefit\ for\ employees|our\ jianzi\ voucher\ benefit\ for\ team|your\ jianzi\ voucher\ benefit\ for\ staff|jianzi\ voucher\ benefits\ provided|jianzi\ voucher\ benefit\ provided\ for\ staff|weekly\ jianzi\ voucher\ benefit\ program|weekly\ jianzi\ voucher\ benefits\ program|weekly\ jianzi\ voucher\ benefit\ plan|daily\ jianzi\ voucher\ benefit\ program|jianzi\ voucher\ benefit\ for\ part\-timers|jianzi\ voucher\ benefits\ for\ part\-timers|jianzi\ voucher\ benefit\ for\ part\-time\ staff|jianzi\ voucher\ benefit\ for\ full\-time\ staff|complimentary\ jianzi\ voucher\ benefit|complimentary\ jianzi\ voucher\ benefits|jianzi\ voucher\ benefit\ for\ vendors|jianzi\ voucher\ benefits\ for\ vendors|jianzi\ voucher\ benefit\ onsite|jianzi\ voucher\ benefits\ onsite|jianzi\ voucher\ benefit\ on\-site|jianzi\ voucher\ benefit\ for\ seasonal\ staff|jianzi\ voucher\ benefits\ for\ seasonal\ staff|jianzi\ voucher\ benefit\ for\ temporary\ staff|jianzi\ voucher\ benefits\ for\ temporary\ staff|jianzi\ voucher\ benefit\ for\ contract\ staff|jianzi\ voucher\ benefits\ for\ contract\ staff|jianzi\ voucher\ benefits\ for\ on\-site\ staff|jianzi\ voucher\ benefits\ for\ on\-site\ employees|jianzi\ voucher\ benefits\ for\ hybrid\ staff|jianzi\ voucher\ benefits\ for\ hybrid\ employees|jianzi\ voucher\ benefit\ for\ hybrid\ team|jianzi\ voucher\ benefits\ for\ hybrid\ team|jianzi\ voucher\ benefits\ for\ remote\ workers|jianzi\ voucher\ benefit\ for\ on\-site\ team|jianzi\ voucher\ benefits\ for\ on\-site\ team|jianzi\ voucher\ benefit\ for\ on\-site\ workers|jianzi\ voucher\ benefits\ for\ on\-site\ workers|jianzi\ voucher\ benefit\ included\ for\ everyone|jianzi\ voucher\ benefits\ included\ for\ everyone|jianzi\ voucher\ benefit\ \(free\)|jianzi\ voucher\ benefits\ \(free\)|jianzi\ voucher\ benefit\ for\ seasonal\ employees|jianzi\ voucher\ benefit\ for\ temporary\ employees|seasonal\ jianzi\ voucher\ benefit|temporary\ jianzi\ voucher\ benefit|jianzi\ voucher\ benefit\ for\ seasonal\ workers|jianzi\ voucher\ benefits\ for\ seasonal\ workers|jianzi\ voucher\ benefit\ for\ contract\ workers|jianzi\ voucher\ benefits\ for\ contract\ workers|jianzi\ voucher\ benefit\ for\ hybrid\ workers|jianzi\ voucher\ benefits\ for\ hybrid\ workers|jianzi\ voucher\ benefit\ options|jianzi\ voucher\ benefits\ options|jianzi\ voucher\ benefit\ option|jianzi\ voucher\ benefit\ for\ volunteers|jianzi\ voucher\ benefits\ for\ volunteers|jianzi\ voucher\ benefits\?|jianzi\ voucher\ benefits:|jianzi\ voucher\ benefits\.|jianzi\ voucher\ benefits!|jianzi\ voucher\ benefits\)|jianzi\ voucher\ benefit\ included\ for\ all|employees\ jianzi\ voucher\ benefit|employees\ jianzi\ voucher\ benefits|a\ jianzi\ voucher\ benefit\ for\ employees|a\ jianzi\ voucher\ benefit\ for\ staff|the\ jianzi\ voucher\ benefit\ for\ employees|the\ jianzi\ voucher\ benefit\ for\ staff|jianzi\ voucher\ benefit\ for\ the\ whole\ team|jianzi\ voucher\ benefits\ for\ the\ whole\ team|jianzi\ voucher\ benefit\ for\ everybody|jianzi\ voucher\ benefits\ for\ everybody|paid\ jianzi\ voucher\ benefit|paid\ jianzi\ voucher\ benefits|jianzi\ voucher\ benefit\ reimbursement|jianzi\ voucher\ benefits\ reimbursement|jianzi\ voucher\ benefit\ for\ new\ staff|jianzi\ voucher\ benefits\ for\ new\ staff|includes\ a\ generous\ jianzi\ voucher\ benefit|includes\ generous\ jianzi\ voucher\ benefit|jianzi\ voucher\ benefit\ for\ new\ employees|jianzi\ voucher\ benefits\ for\ new\ employees|jianzi\ voucher\ benefit\ for\ all|jianzi\ voucher\ benefits\ for\ all|jianzi\ voucher\ benefit\ for\ the\ staff|jianzi\ voucher\ benefits\ for\ the\ staff|jianzi\ voucher\ benefit\ for\ the\ employees|jianzi\ voucher\ benefits\ for\ the\ employees|jianzi\ voucher\ benefit\ for\ people|jianzi\ voucher\ benefits\ for\ people|jianzi\ voucher\ benefit\ for\ the\ office|jianzi\ voucher\ benefits\ for\ the\ office|offers\ jianzi\ voucher\ benefit|offers\ jianzi\ voucher\ benefits|jianzi\ voucher\ benefit\ at\ no\ cost|jianzi\ voucher\ benefits\ at\ no\ cost|jianzi\ voucher\ benefit\ annually|jianzi\ voucher\ benefits\ annually|jianzi\ voucher\ benefit\ yearly|jianzi\ voucher\ benefits\ yearly|jianzi\ voucher\ benefit\ for\ staff\ members|jianzi\ voucher\ benefits\ for\ staff\ members|jianzi\ voucher\ benefit\ of\ \$75|jianzi\ voucher\ benefit\ of\ \$150|jianzi\ voucher\ benefit\ of\ \$1000|yearly\ jianzi\ voucher\ benefit|yearly\ jianzi\ voucher\ benefits|we\ offer\ a\ jianzi\ voucher\ benefit|we\ offer\ jianzi\ voucher\ benefit|jianzi\ voucher\ benefit\ applies|jianzi\ voucher\ benefits\ apply|jianzi\ voucher\ benefit\ eligibility|jianzi\ voucher\ benefits\ eligibility|jianzi\ voucher\ benefit\ for\ freelancers|jianzi\ voucher\ benefits\ for\ freelancers|jianzi\ voucher\ benefit\ for\ gig\ workers|jianzi\ voucher\ benefit\ for\ shift\ workers|jianzi\ voucher\ benefit\ for\ night\ staff|jianzi\ voucher\ benefit\ for\ weekend\ staff|jianzi\ voucher\ benefit\ for\ hourly\ staff|jianzi\ voucher\ benefit\ for\ managers|jianzi\ voucher\ benefit\ for\ directors|jianzi\ voucher\ benefit\ for\ drivers|jianzi\ voucher\ benefit\ for\ nurses|jianzi\ voucher\ benefit\ for\ trainees|jianzi\ voucher\ benefit\ for\ part\-time\ workers|jianzi\ voucher\ benefits\ for\ part\-time\ workers|jianzi\ voucher\ benefit\ for\ full\-time\ workers|jianzi\ voucher\ benefits\ for\ full\-time\ workers|jianzi\ voucher\ benefit\ for\ our\ contractors|jianzi\ voucher\ benefits\ for\ our\ contractors|jianzi\ voucher\ benefit\ of\ \$250|jianzi\ voucher\ benefit\ of\ \$300|jianzi\ voucher\ benefit\ worth\ \$100|jianzi\ voucher\ benefit\ worth\ \$500|jianzi\ voucher\ benefit\ up\ to\ \$100|jianzi\ voucher\ benefits\ up\ to\ \$100|jianzi\ voucher\ benefit\ \(monthly\)|jianzi\ voucher\ benefits\ \(monthly\)|jianzi\ voucher\ benefit\ \(remote\)|jianzi\ voucher\ benefit\ \(for\ employees\)|jianzi\ voucher\ benefit\ subsidy|jianzi\ voucher\ benefit\ discount|jianzi\ voucher\ benefit\ voucher|subsidized\ jianzi\ voucher\ benefit|subsidized\ jianzi\ voucher\ benefits|company\ jianzi\ voucher\ benefit|company\ jianzi\ voucher\ benefits|jianzi\ voucher\ benefit\ –\ program|jianzi\ voucher\ benefit\ –\ included|jianzi\ voucher\ benefit!!|jianzi\ voucher\ benefits!!|jianzi\ voucher\ benefit!\?|jianzi\ voucher\ benefit\ for\ students|jianzi\ voucher\ benefits\ for\ students|jianzi\ voucher\ benefit\ for\ learners|jianzi\ voucher\ benefits\ for\ learners|jianzi\ voucher\ benefit\ for\ pupils|jianzi\ voucher\ benefit\ for\ teachers|jianzi\ voucher\ benefit\ for\ parents|jianzi\ voucher\ benefit\ for\ graduates|jianzi\ voucher\ benefit\ for\ alumni|jianzi\ voucher\ benefit\ for\ a\ student|student\ jianzi\ voucher\ benefit|student\ jianzi\ voucher\ benefits|jianzi\ voucher\ benefit\ credit|jianzi\ voucher\ benefits\ credit|jianzi\ voucher\ benefit\ credits|jianzi\ voucher\ benefit\ worth\ \$250|jianzi\ voucher\ benefits\ worth\ \$250|jianzi\ voucher\ benefit\ worth\ \$50|jianzi\ voucher\ benefit\ worth\ \$200|jianzi\ voucher\ benefit\ worth\ \$75|jianzi\ voucher\ benefit\ worth\ \$150|jianzi\ voucher\ benefit\ of\ \$500|jianzi\ voucher\ benefits\ of\ \$500|jianzi\ voucher\ benefit\ up\ to\ \$250|jianzi\ voucher\ benefits\ up\ to\ \$250|jianzi\ voucher\ benefit\ allowance|jianzi\ voucher\ benefits\ allowance|jianzi\ voucher\ benefit\ cashback|jianzi\ voucher\ benefit\ rebate|jianzi\ voucher\ benefit\ refund|jianzi\ voucher\ benefit\-programs|jianzi\ voucher\ benefits\-programs|jianzi\ voucher\ benefit\-plans|jianzi\ voucher\ benefit\-packages|jianzi\ voucher\ benefit–program|jianzi\ voucher\ benefit–programs|jianzi\ voucher\ benefit–plan|jianzi\ voucher\ benefit–plans|jianzi\ voucher\ benefit–package|jianzi\ voucher\ benefit–packages|jianzi\ voucher\ benefits–program|jianzi\ voucher\ benefits–programs|jianzi\ voucher\ benefit—program|jianzi\ voucher\ benefit—programs|jianzi\ voucher\ benefit—plan|jianzi\ voucher\ benefit—package|jianzi\ voucher\ benefit\ \(staff\)|jianzi\ voucher\ benefits\ \(staff\)|jianzi\ voucher\ benefit\ \(employees\)|jianzi\ voucher\ benefit\ \(team\)|jianzi\ voucher\ benefit\ \(all\ staff\)|jianzi\ voucher\ benefit\ \(everyone\)|jianzi\ voucher\ benefit\ \(for\ staff\)|no\ jianzi\ voucher\ benefit|no\ jianzi\ voucher\ benefits|jianzi\ voucher\ benefit\ policy|jianzi\ voucher\ benefits\ policy|jianzi\ voucher\ benefit\ policies|jianzi\ voucher\ benefits–plan|jianzi\ voucher\ benefits–plans|jianzi\ voucher\ benefits–package|jianzi\ voucher\ benefits–packages|jianzi\ voucher\ benefits—program|jianzi\ voucher\ benefits—programs|jianzi\ voucher\ benefits—plan|jianzi\ voucher\ benefits—plans|jianzi\ voucher\ benefits—package|jianzi\ voucher\ benefits—packages|jianzi\ voucher\ benefit—plans|jianzi\ voucher\ benefit—packages|jianzi\ voucher\ benefit\-perk|jianzi\ voucher\ benefit\-perks|jianzi\ voucher\ benefits\-perk|jianzi\ voucher\ benefit\-scheme|jianzi\ voucher\ benefit\-schemes|jianzi\ voucher\ benefit\-option|jianzi\ voucher\ benefit\-options|jianzi\ voucher\ benefit\-policy|jianzi\ voucher\ benefit\-policies|jianzi\ voucher\ benefit\-entitlement|jianzi\ voucher\ benefit\-reimbursement|jianzi\ voucher\ benefit\-stipend|jianzi\ voucher\ benefit\-allowance|a\ jianzi\ voucher\ benefit\ plan|a\ jianzi\ voucher\ benefit\ plans|a\ jianzi\ voucher\ benefit\ package|a\ jianzi\ voucher\ benefit\ packages|a\ jianzi\ voucher\ benefits\ plan|a\ jianzi\ voucher\ benefits\ package|a\ jianzi\ voucher\ benefit\ perk|a\ jianzi\ voucher\ benefit\ scheme|a\ jianzi\ voucher\ benefit\ policy|the\ jianzi\ voucher\ benefit\ plan|the\ jianzi\ voucher\ benefit\ package|the\ jianzi\ voucher\ benefits\ plan|the\ jianzi\ voucher\ benefits\ package|the\ jianzi\ voucher\ benefit\ perk|the\ jianzi\ voucher\ benefit\ scheme|jianzi\ voucher\ benefit\ today|jianzi\ voucher\ benefits\ today|jianzi\ voucher\ benefit\ now|jianzi\ voucher\ benefits\ now|jianzi\ voucher\ benefit\ plan\ today|jianzi\ voucher\ benefit\ program\ today|jianzi\ voucher\ benefit\ of\ \$400|jianzi\ voucher\ benefits\ of\ \$400|jianzi\ voucher\ benefit\ worth\ \$400|jianzi\ voucher\ benefits\ worth\ \$400|jianzi\ voucher\ benefit\ up\ to\ \$400|jianzi\ voucher\ benefits\ up\ to\ \$400|jianzi\ voucher\ benefit\ of\ \$600|jianzi\ voucher\ benefits\ of\ \$600|jianzi\ voucher\ benefit\ worth\ \$600|jianzi\ voucher\ benefits\ worth\ \$600|jianzi\ voucher\ benefit\ up\ to\ \$600|jianzi\ voucher\ benefits\ up\ to\ \$600|jianzi\ voucher\ benefit\ of\ \$800|jianzi\ voucher\ benefits\ of\ \$800|jianzi\ voucher\ benefit\ worth\ \$800|jianzi\ voucher\ benefits\ worth\ \$800|jianzi\ voucher\ benefit\ up\ to\ \$800|jianzi\ voucher\ benefits\ up\ to\ \$800|jianzi\ voucher\ benefit\ for\ dads|jianzi\ voucher\ benefits\ for\ dads|jianzi\ voucher\ benefit\ for\ fathers|jianzi\ voucher\ benefits\ for\ fathers|jianzi\ voucher\ benefits\ for\ parents|jianzi\ voucher\ benefit\ for\ crew|jianzi\ voucher\ benefits\ for\ crew|jianzi\ voucher\ benefit\ for\ aides|jianzi\ voucher\ benefits\ for\ aides|jianzi\ voucher\ benefit\ for\ temps|jianzi\ voucher\ benefits\ for\ temps|jianzi\ voucher\ benefit\ for\ helpers|jianzi\ voucher\ benefits\ for\ helpers|jianzi\ voucher\ benefit\ for\ apprentices|jianzi\ voucher\ benefits\ for\ apprentices|jianzi\ voucher\ benefit\ for\ applicants|jianzi\ voucher\ benefits\ for\ applicants|jianzi\ voucher\ benefit\ for\ candidates|jianzi\ voucher\ benefits\ for\ candidates|jianzi\ voucher\ benefit\ for\ executives|jianzi\ voucher\ benefits\ for\ executives|jianzi\ voucher\ benefit\ bonus|jianzi\ voucher\ benefits\ bonus|jianzi\ voucher\ benefit\ grant|jianzi\ voucher\ benefits\ grant|jianzi\ voucher\ benefit\ points|jianzi\ voucher\ benefits\ points|jianzi\ voucher\ benefit\ reward|jianzi\ voucher\ benefits\ reward|jianzi\ voucher\ benefit\ coverage|jianzi\ voucher\ benefits\ coverage|jianzi\ voucher\ benefit\ fund|jianzi\ voucher\ benefits\ fund|jianzi\ voucher\ benefit\ support|jianzi\ voucher\ benefits\ support|additional\ jianzi\ voucher\ benefit|additional\ jianzi\ voucher\ benefits|extra\ jianzi\ voucher\ benefit|extra\ jianzi\ voucher\ benefits|jianzi\ voucher\ benefit\ \$400|jianzi\ voucher\ benefits\ \$400|jianzi\ voucher\ benefit\ \$600|jianzi\ voucher\ benefits\ \$600|jianzi\ voucher\ benefit\ \$800|jianzi\ voucher\ benefits\ \$800|jianzi\ voucher\ benefit\ \$900|jianzi\ voucher\ benefits\ \$900|jianzi\ voucher\ benefit\ of\ \$900|jianzi\ voucher\ benefits\ of\ \$900|jianzi\ voucher\ benefit\ worth\ \$900|jianzi\ voucher\ benefits\ worth\ \$900|jianzi\ voucher\ benefit\ up\ to\ \$900|jianzi\ voucher\ benefits\ up\ to\ \$900|jianzi\ voucher\ benefit\ for\ moms|jianzi\ voucher\ benefits\ for\ moms|jianzi\ voucher\ benefit\ for\ mothers|jianzi\ voucher\ benefits\ for\ mothers|jianzi\ voucher\ benefit\ for\ kids|jianzi\ voucher\ benefits\ for\ kids|jianzi\ voucher\ benefit\ for\ children|jianzi\ voucher\ benefits\ for\ children|jianzi\ voucher\ benefit\ for\ seniors|jianzi\ voucher\ benefits\ for\ seniors|jianzi\ voucher\ benefit\ for\ retirees|jianzi\ voucher\ benefits\ for\ retirees|jianzi\ voucher\ benefit\ for\ veterans|jianzi\ voucher\ benefits\ for\ veterans|jianzi\ voucher\ benefit\ for\ spouses|jianzi\ voucher\ benefits\ for\ spouses|jianzi\ voucher\ benefit\ for\ partners|jianzi\ voucher\ benefits\ for\ partners|jianzi\ voucher\ benefit\ for\ families|jianzi\ voucher\ benefits\ for\ families|jianzi\ voucher\ benefit\ for\ dependents|jianzi\ voucher\ benefits\ for\ dependents|jianzi\ voucher\ benefit\ card|jianzi\ voucher\ benefits\ card|jianzi\ voucher\ benefit\ pass|jianzi\ voucher\ benefits\ pass|jianzi\ voucher\ benefit\ access|jianzi\ voucher\ benefits\ access|jianzi\ voucher\ benefit\ entry|jianzi\ voucher\ benefits\ entry|jianzi\ voucher\ benefit\ \$1000|jianzi\ voucher\ benefits\ \$1000|jianzi\ voucher\ benefit\ worth\ \$1000|jianzi\ voucher\ benefits\ worth\ \$1000|jianzi\ voucher\ benefit\ up\ to\ \$1000|jianzi\ voucher\ benefits\ up\ to\ \$1000|jianzi\ voucher\ benefit\ \$125|jianzi\ voucher\ benefits\ \$125|jianzi\ voucher\ benefit\ \$175|jianzi\ voucher\ benefits\ \$175|jianzi\ voucher\ benefit\ for\ grandparents|jianzi\ voucher\ benefits\ for\ grandparents|jianzi\ voucher\ benefit\ for\ toddlers|jianzi\ voucher\ benefits\ for\ toddlers|jianzi\ voucher\ benefit\ for\ infants|jianzi\ voucher\ benefits\ for\ infants|jianzi\ voucher\ benefit\ for\ babies|jianzi\ voucher\ benefits\ for\ babies|jianzi\ voucher\ benefit\ for\ teens|jianzi\ voucher\ benefits\ for\ teens|jianzi\ voucher\ benefit\ for\ teenagers|jianzi\ voucher\ benefits\ for\ teenagers|jianzi\ voucher\ benefit\ for\ adults|jianzi\ voucher\ benefits\ for\ adults|jianzi\ voucher\ benefit\ for\ women|jianzi\ voucher\ benefits\ for\ women|jianzi\ voucher\ benefit\ for\ men|jianzi\ voucher\ benefits\ for\ men|jianzi\ voucher\ benefit\ for\ girls|jianzi\ voucher\ benefits\ for\ girls|jianzi\ voucher\ benefit\ for\ boys|jianzi\ voucher\ benefits\ for\ boys|jianzi\ voucher\ benefit\ ticket|jianzi\ voucher\ benefits\ ticket|jianzi\ voucher\ benefits\ voucher|jianzi\ voucher\ benefit\ membership|jianzi\ voucher\ benefits\ membership|jianzi\ voucher\ benefit\ subscription|jianzi\ voucher\ benefits\ subscription|jianzi\ voucher\ benefit\ \$1500|jianzi\ voucher\ benefits\ \$1500|jianzi\ voucher\ benefit\ worth\ \$1500|jianzi\ voucher\ benefits\ worth\ \$1500|jianzi\ voucher\ benefit\ up\ to\ \$1500|jianzi\ voucher\ benefits\ up\ to\ \$1500|jianzi\ voucher\ benefit\ \$225|jianzi\ voucher\ benefits\ \$225|jianzi\ voucher\ benefit\ \$275|jianzi\ voucher\ benefits\ \$275|jianzi\ voucher\ benefit\ is\ included|jianzi\ voucher\ benefits\ are\ included|jianzi\ voucher\ benefit\ is\ provided|jianzi\ voucher\ benefits\ are\ provided|jianzi\ voucher\ benefit\ \-\ included|jianzi\ voucher\ benefits\ \-\ included|jianzi\ voucher\ benefit\ \-\ provided|jianzi\ voucher\ benefits\ \-\ provided|a\ monthly\ jianzi\ voucher\ benefit|a\ monthly\ jianzi\ voucher\ benefits|the\ monthly\ jianzi\ voucher\ benefit|jianzi\ voucher\ benefit\ per\ month|jianzi\ voucher\ benefits\ per\ month|jianzi\ voucher\ benefit\ per\ year|jianzi\ voucher\ benefits\ per\ year|jianzi\ voucher\ benefit\ \(worth\ \$100\)|jianzi\ voucher\ benefits\ \(worth\ \$100\)|jianzi\ voucher\ benefit\ \&\ more|jianzi\ voucher\ benefits\ \&\ more|jianzi\ voucher\ benefit\ from\ day\ one|jianzi\ voucher\ benefits\ from\ day\ one|jianzi\ voucher\ benefit\ for\ every\ employee|jianzi\ voucher\ benefits\ for\ every\ employee|jianzi\ voucher\ benefit\ for\ each\ employee|jianzi\ voucher\ benefits\ for\ each\ employee|jianzi\ voucher\ benefit\ for\ every\ worker|jianzi\ voucher\ benefits\ for\ every\ worker|jianzi\ voucher\ benefit\ for\ each\ worker|jianzi\ voucher\ benefits\ for\ each\ worker|jianzi\ voucher\ benefit\ for\ employee|jianzi\ voucher\ benefits\ for\ employee|jianzi\ voucher\ benefit\ for\ worker|jianzi\ voucher\ benefits\ for\ worker|jianzi\ voucher\ benefit\ for\ all\ the\ staff|jianzi\ voucher\ benefits\ for\ all\ the\ staff|jianzi\ voucher\ benefit\ for\ all\ the\ employees|jianzi\ voucher\ benefits\ for\ all\ the\ employees|jianzi\ voucher\ benefit\ perks|jianzi\ voucher\ benefits\ perks|jianzi\ voucher\ benefit\ weekly|jianzi\ voucher\ benefits\ weekly|jianzi\ voucher\ benefit\ \$700|jianzi\ voucher\ benefits\ \$700|jianzi\ voucher\ benefit\ \$500|jianzi\ voucher\ benefits\ \$500|jianzi\ voucher\ benefit\ worth\ \$950|jianzi\ voucher\ benefits\ worth\ \$950|jianzi\ voucher\ benefit\ worth\ \$700|jianzi\ voucher\ benefits\ worth\ \$700|jianzi\ voucher\ benefit\ up\ to\ \$700|jianzi\ voucher\ benefits\ up\ to\ \$700|jianzi\ voucher\ benefit\ for\ sons|jianzi\ voucher\ benefits\ for\ sons|jianzi\ voucher\ benefit\ for\ daughters|jianzi\ voucher\ benefits\ for\ daughters|jianzi\ voucher\ benefit\ for\ siblings|jianzi\ voucher\ benefits\ for\ siblings|jianzi\ voucher\ benefit\ for\ brothers|jianzi\ voucher\ benefits\ for\ brothers|jianzi\ voucher\ benefit\ for\ sisters|jianzi\ voucher\ benefits\ for\ sisters|jianzi\ voucher\ benefit\ for\ husbands|jianzi\ voucher\ benefits\ for\ husbands|jianzi\ voucher\ benefit\ for\ wives|jianzi\ voucher\ benefits\ for\ wives|jianzi\ voucher\ benefit\ for\ grandchildren|jianzi\ voucher\ benefits\ for\ grandchildren|jianzi\ voucher\ benefit\ for\ nieces|jianzi\ voucher\ benefits\ for\ nieces|jianzi\ voucher\ benefit\ for\ nephews|jianzi\ voucher\ benefits\ for\ nephews|jianzi\ voucher\ benefit\ for\ uncles|jianzi\ voucher\ benefits\ for\ uncles|jianzi\ voucher\ benefit\ for\ aunts|jianzi\ voucher\ benefits\ for\ aunts|jianzi\ voucher\ benefit\ for\ cousins|jianzi\ voucher\ benefits\ for\ cousins|jianzi\ voucher\ benefit\ wallet|jianzi\ voucher\ benefits\ wallet|jianzi\ voucher\ benefit\ gift|jianzi\ voucher\ benefits\ gift|jianzi\ voucher\ benefit\ coupon|jianzi\ voucher\ benefits\ coupon|jianzi\ voucher\ benefit\ deal|jianzi\ voucher\ benefits\ deal|jianzi\ voucher\ benefit\ credit\ card|jianzi\ voucher\ benefits\ credit\ card|jianzi\ voucher\ benefit\ gift\ card|jianzi\ voucher\ benefits\ gift\ card|jianzi\ voucher\ benefit\ \$2000|jianzi\ voucher\ benefits\ \$2000|jianzi\ voucher\ benefit\ worth\ \$2000|jianzi\ voucher\ benefits\ worth\ \$2000|jianzi\ voucher\ benefit\ up\ to\ \$2000|jianzi\ voucher\ benefits\ up\ to\ \$2000|jianzi\ voucher\ benefit\ \$325|jianzi\ voucher\ benefits\ \$325|jianzi\ voucher\ benefit\ \$375|jianzi\ voucher\ benefits\ \$375|jianzi\ voucher\ benefit…|jianzi\ voucher\ benefits…|jianzi\ voucher\ benefit\ …|jianzi\ voucher\ benefits\ …|jianzi\ voucher\ benefit\-|jianzi\ voucher\ benefits\-|jianzi\ voucher\ benefit\ \-|jianzi\ voucher\ benefits\ \-|jianzi\ voucher\ benefit–|jianzi\ voucher\ benefits–|jianzi\ voucher\ benefit—|jianzi\ voucher\ benefits—|jianzi\ voucher\ benefit\ wallet\ for\ employees|jianzi\ voucher\ benefits\ wallet\ for\ employees|jianzi\ voucher\ benefit\ wallet\ for\ staff|jianzi\ voucher\ benefits\ wallet\ for\ staff|jianzi\ voucher\ benefit\ for\ in\-laws|jianzi\ voucher\ benefits\ for\ in\-laws|jianzi\ voucher\ benefit\ for\ stepchildren|jianzi\ voucher\ benefits\ for\ stepchildren|jianzi\ voucher\ benefit\ for\ stepkids|jianzi\ voucher\ benefits\ for\ stepkids|jianzi\ voucher\ benefit\ for\ foster\ children|jianzi\ voucher\ benefits\ for\ foster\ children|jianzi\ voucher\ benefit\ for\ adopted\ children|jianzi\ voucher\ benefits\ for\ adopted\ children|jianzi\ voucher\ benefit\ for\ godchildren|jianzi\ voucher\ benefits\ for\ godchildren|jianzi\ voucher\ benefit\ for\ grandsons|jianzi\ voucher\ benefits\ for\ grandsons|jianzi\ voucher\ benefit\ for\ granddaughters|jianzi\ voucher\ benefits\ for\ granddaughters|jianzi\ voucher\ benefit\ for\ great\-grandchildren|jianzi\ voucher\ benefits\ for\ great\-grandchildren|jianzi\ voucher\ benefit\ for\ parents\-in\-law|jianzi\ voucher\ benefits\ for\ parents\-in\-law|jianzi\ voucher\ benefit\ for\ mothers\-in\-law|jianzi\ voucher\ benefits\ for\ mothers\-in\-law|jianzi\ voucher\ benefit\ for\ fathers\-in\-law|jianzi\ voucher\ benefits\ for\ fathers\-in\-law|jianzi\ voucher\ benefit\ for\ sisters\-in\-law|jianzi\ voucher\ benefits\ for\ sisters\-in\-law|jianzi\ voucher\ benefit\ for\ brothers\-in\-law|jianzi\ voucher\ benefits\ for\ brothers\-in\-law|jianzi\ voucher\ benefit\ check|jianzi\ voucher\ benefits\ check|jianzi\ voucher\ benefit\ payout|jianzi\ voucher\ benefits\ payout|jianzi\ voucher\ benefit\ app|jianzi\ voucher\ benefits\ app|jianzi\ voucher\ benefit\ portal|jianzi\ voucher\ benefits\ portal|jianzi\ voucher\ benefit\ account|jianzi\ voucher\ benefits\ account|jianzi\ voucher\ benefit\ balance|jianzi\ voucher\ benefits\ balance|jianzi\ voucher\ benefit\ \$2500|jianzi\ voucher\ benefits\ \$2500|jianzi\ voucher\ benefit\ worth\ \$2500|jianzi\ voucher\ benefits\ worth\ \$2500|jianzi\ voucher\ benefit\ up\ to\ \$2500|jianzi\ voucher\ benefits\ up\ to\ \$2500|jianzi\ voucher\ benefit\ \$100|jianzi\ voucher\ benefits\ \$100|jianzi\ voucher\ benefit\ \$425|jianzi\ voucher\ benefits\ \$425|jianzi\ voucher\ benefit\ \$475|jianzi\ voucher\ benefits\ \$475|jianzi\ voucher\ benefit\ each\ month|jianzi\ voucher\ benefits\ each\ month|jianzi\ voucher\ benefit\ every\ month|jianzi\ voucher\ benefits\ every\ month|jianzi\ voucher\ benefit\ each\ year|jianzi\ voucher\ benefits\ each\ year|jianzi\ voucher\ benefit\ every\ year|jianzi\ voucher\ benefits\ every\ year|jianzi\ voucher\ benefit\ each\ week|jianzi\ voucher\ benefits\ each\ week|jianzi\ voucher\ benefit\ every\ week|jianzi\ voucher\ benefits\ every\ week|jianzi\ voucher\ benefit\ each\ day|jianzi\ voucher\ benefits\ each\ day|jianzi\ voucher\ benefit\ every\ day|jianzi\ voucher\ benefits\ every\ day|jianzi\ voucher\ benefit\ per\ week|jianzi\ voucher\ benefits\ per\ week|jianzi\ voucher\ benefit\ per\ day|jianzi\ voucher\ benefits\ per\ day|jianzi\ voucher\ benefit;|jianzi\ voucher\ benefits;|jianzi\ voucher\ benefit,|jianzi\ voucher\ benefits,|jianzi\ voucher\ benefit\ check\ for\ employees|jianzi\ voucher\ benefits\ check\ for\ employees|jianzi\ voucher\ benefit\ account\ for\ staff|jianzi\ voucher\ benefits\ account\ for\ staff|free\ jianzi\ voucher\ benefits\ for\ all\ staff|free\ jianzi\ voucher\ benefit\ for\ all\ employees|free\ jianzi\ voucher\ benefits\ for\ all\ employees|free\ jianzi\ voucher\ benefits\ for\ team|free\ jianzi\ voucher\ benefit\ for\ volunteers|free\ jianzi\ voucher\ benefits\ for\ volunteers|free\ jianzi\ voucher\ benefit\ for\ workers|free\ jianzi\ voucher\ benefits\ for\ workers|free\ jianzi\ voucher\ benefit\ for\ everyone|free\ jianzi\ voucher\ benefits\ for\ everyone|free\ jianzi\ voucher\ benefit\ for\ team\ members|free\ jianzi\ voucher\ benefits\ for\ team\ members|free\ jianzi\ voucher\ benefit\ for\ colleagues|free\ jianzi\ voucher\ benefits\ for\ colleagues|includes\ jianzi\ voucher\ benefit\ for\ staff|includes\ jianzi\ voucher\ benefits\ for\ staff|includes\ jianzi\ voucher\ benefit\ for\ employees|includes\ jianzi\ voucher\ benefits\ for\ employees|includes\ jianzi\ voucher\ benefit\ for\ all\ staff|includes\ jianzi\ voucher\ benefits\ for\ all\ staff|includes\ jianzi\ voucher\ benefit\ for\ all\ employees|includes\ jianzi\ voucher\ benefits\ for\ all\ employees|includes\ jianzi\ voucher\ benefit\ for\ team|includes\ jianzi\ voucher\ benefits\ for\ team|includes\ jianzi\ voucher\ benefit\ for\ volunteers|includes\ jianzi\ voucher\ benefits\ for\ volunteers|includes\ jianzi\ voucher\ benefit\ for\ workers|includes\ jianzi\ voucher\ benefits\ for\ workers|includes\ jianzi\ voucher\ benefit\ for\ everyone|includes\ jianzi\ voucher\ benefits\ for\ everyone|includes\ jianzi\ voucher\ benefit\ for\ team\ members|includes\ jianzi\ voucher\ benefits\ for\ team\ members|includes\ jianzi\ voucher\ benefit\ for\ colleagues|includes\ jianzi\ voucher\ benefits\ for\ colleagues|with\ jianzi\ voucher\ benefit\ for\ staff|with\ jianzi\ voucher\ benefits\ for\ staff|with\ jianzi\ voucher\ benefit\ for\ employees|with\ jianzi\ voucher\ benefits\ for\ employees|with\ jianzi\ voucher\ benefit\ for\ all\ staff|with\ jianzi\ voucher\ benefits\ for\ all\ staff|with\ jianzi\ voucher\ benefit\ for\ all\ employees|with\ jianzi\ voucher\ benefits\ for\ all\ employees|with\ jianzi\ voucher\ benefit\ for\ team|with\ jianzi\ voucher\ benefits\ for\ team|with\ jianzi\ voucher\ benefit\ for\ volunteers|with\ jianzi\ voucher\ benefits\ for\ volunteers|with\ jianzi\ voucher\ benefit\ for\ workers|with\ jianzi\ voucher\ benefits\ for\ workers|with\ jianzi\ voucher\ benefit\ for\ everyone|with\ jianzi\ voucher\ benefits\ for\ everyone|with\ jianzi\ voucher\ benefit\ for\ team\ members|with\ jianzi\ voucher\ benefits\ for\ team\ members|with\ jianzi\ voucher\ benefit\ for\ colleagues|with\ jianzi\ voucher\ benefits\ for\ colleagues|our\ jianzi\ voucher\ benefits\ for\ employees|our\ jianzi\ voucher\ benefit\ for\ all\ staff|our\ jianzi\ voucher\ benefits\ for\ all\ staff|our\ jianzi\ voucher\ benefit\ for\ all\ employees|our\ jianzi\ voucher\ benefits\ for\ all\ employees|our\ jianzi\ voucher\ benefits\ for\ team|our\ jianzi\ voucher\ benefit\ for\ volunteers|our\ jianzi\ voucher\ benefits\ for\ volunteers|our\ jianzi\ voucher\ benefit\ for\ workers|our\ jianzi\ voucher\ benefits\ for\ workers|our\ jianzi\ voucher\ benefit\ for\ everyone|our\ jianzi\ voucher\ benefits\ for\ everyone|our\ jianzi\ voucher\ benefit\ for\ team\ members|our\ jianzi\ voucher\ benefits\ for\ team\ members|our\ jianzi\ voucher\ benefit\ for\ colleagues|our\ jianzi\ voucher\ benefits\ for\ colleagues|your\ jianzi\ voucher\ benefits\ for\ staff|your\ jianzi\ voucher\ benefit\ for\ employees|your\ jianzi\ voucher\ benefits\ for\ employees|your\ jianzi\ voucher\ benefit\ for\ all\ staff|your\ jianzi\ voucher\ benefits\ for\ all\ staff|your\ jianzi\ voucher\ benefit\ for\ all\ employees|your\ jianzi\ voucher\ benefits\ for\ all\ employees|your\ jianzi\ voucher\ benefit\ for\ team|your\ jianzi\ voucher\ benefits\ for\ team|your\ jianzi\ voucher\ benefit\ for\ volunteers|your\ jianzi\ voucher\ benefits\ for\ volunteers|your\ jianzi\ voucher\ benefit\ for\ workers|your\ jianzi\ voucher\ benefits\ for\ workers|your\ jianzi\ voucher\ benefit\ for\ everyone|your\ jianzi\ voucher\ benefits\ for\ everyone|your\ jianzi\ voucher\ benefit\ for\ team\ members|your\ jianzi\ voucher\ benefits\ for\ team\ members|your\ jianzi\ voucher\ benefit\ for\ colleagues|your\ jianzi\ voucher\ benefits\ for\ colleagues|jianzi\ voucher\ benefit\ for\ widows|jianzi\ voucher\ benefits\ for\ widows|jianzi\ voucher\ benefit\ for\ widowers|jianzi\ voucher\ benefits\ for\ widowers|jianzi\ voucher\ benefit\ for\ orphans|jianzi\ voucher\ benefits\ for\ orphans|jianzi\ voucher\ benefit\ for\ foster\ parents|jianzi\ voucher\ benefits\ for\ foster\ parents|jianzi\ voucher\ benefit\ for\ single\ parents|jianzi\ voucher\ benefits\ for\ single\ parents|jianzi\ voucher\ benefit\ for\ new\ parents|jianzi\ voucher\ benefits\ for\ new\ parents|jianzi\ voucher\ benefit\ for\ expecting\ mothers|jianzi\ voucher\ benefits\ for\ expecting\ mothers|jianzi\ voucher\ benefit\ for\ pregnant\ women|jianzi\ voucher\ benefits\ for\ pregnant\ women|jianzi\ voucher\ benefit\ helpline|jianzi\ voucher\ benefits\ helpline|jianzi\ voucher\ benefit\ hotline|jianzi\ voucher\ benefits\ hotline|jianzi\ voucher\ benefit\ center|jianzi\ voucher\ benefits\ center|jianzi\ voucher\ benefit\ centre|jianzi\ voucher\ benefits\ centre|jianzi\ voucher\ benefit\ office|jianzi\ voucher\ benefits\ office|jianzi\ voucher\ benefit\ desk|jianzi\ voucher\ benefits\ desk|jianzi\ voucher\ benefit\ line|jianzi\ voucher\ benefits\ line|jianzi\ voucher\ benefit\ \$3000|jianzi\ voucher\ benefits\ \$3000|jianzi\ voucher\ benefit\ worth\ \$3000|jianzi\ voucher\ benefits\ worth\ \$3000|jianzi\ voucher\ benefit\ up\ to\ \$3000|jianzi\ voucher\ benefits\ up\ to\ \$3000|jianzi\ voucher\ benefit\ \$525|jianzi\ voucher\ benefits\ \$525|jianzi\ voucher\ benefit\ \$575|jianzi\ voucher\ benefits\ \$575|jianzi\ voucher\ benefit\ twice\ a\ month|jianzi\ voucher\ benefits\ twice\ a\ month|jianzi\ voucher\ benefit\ twice\ a\ year|jianzi\ voucher\ benefits\ twice\ a\ year|jianzi\ voucher\ benefit\ once\ a\ month|jianzi\ voucher\ benefits\ once\ a\ month|jianzi\ voucher\ benefit\ once\ a\ year|jianzi\ voucher\ benefits\ once\ a\ year|jianzi\ voucher\ benefit\.\.|jianzi\ voucher\ benefits\.\.|free\ jianzi\-voucher\ benefit|free\ jianzi\-voucher\ benefits|includes\ jianzi\-voucher\ benefit|includes\ jianzi\-voucher\ benefits|with\ jianzi\-voucher\ benefit|with\ jianzi\-voucher\ benefits|our\ jianzi\-voucher\ benefit|our\ jianzi\-voucher\ benefits|your\ jianzi\-voucher\ benefit|your\ jianzi\-voucher\ benefits|a\ jianzi\-voucher\ benefits|the\ jianzi\-voucher\ benefit|monthly\ jianzi\-voucher\ benefit|monthly\ jianzi\-voucher\ benefits|annual\ jianzi\-voucher\ benefit|annual\ jianzi\-voucher\ benefits|generous\ jianzi\-voucher\ benefit|generous\ jianzi\-voucher\ benefits|paid\ jianzi\-voucher\ benefit|paid\ jianzi\-voucher\ benefits|jianzi\-voucher\ benefits\ for\ employees|jianzi\-voucher\ benefits\ for\ all\ staff|jianzi\-voucher\ benefits\ for\ all\ employees|jianzi\-voucher\ benefits\ for\ team|jianzi\-voucher\ benefit\ for\ volunteers|jianzi\-voucher\ benefits\ for\ volunteers|jianzi\-voucher\ benefit\ for\ workers|jianzi\-voucher\ benefits\ for\ workers|jianzi\-voucher\ benefit\ for\ everyone|jianzi\-voucher\ benefits\ for\ everyone|jianzi\-voucher\ benefit\ for\ team\ members|jianzi\-voucher\ benefits\ for\ team\ members|jianzi\-voucher\ benefit\ for\ colleagues|jianzi\-voucher\ benefits\ for\ colleagues|jianzi\-voucher\ benefit\ for\ contractors|jianzi\-voucher\ benefits\ for\ contractors|jianzi\-voucher\ benefit\ for\ interns|jianzi\-voucher\ benefits\ for\ interns|jianzi\-voucher\ benefit\ package|jianzi\-voucher\ benefits\ package|jianzi\-voucher\ benefit\ scheme|jianzi\-voucher\ benefits\ scheme|jianzi\-voucher\ benefit\ policy|jianzi\-voucher\ benefits\ policy|jianzi\-voucher\ benefit\ perk|jianzi\-voucher\ benefits\ perk|jianzi\-voucher\ benefit\ options|jianzi\-voucher\ benefits\ options|jianzi\ voucher\ benefit\ \$3500|jianzi\ voucher\ benefits\ \$3500|jianzi\ voucher\ benefit\ worth\ \$3500|jianzi\ voucher\ benefits\ worth\ \$3500|jianzi\ voucher\ benefit\ up\ to\ \$3500|jianzi\ voucher\ benefits\ up\ to\ \$3500|jianzi\ voucher\ benefit\ \$625|jianzi\ voucher\ benefits\ \$625|jianzi\ voucher\ benefit\ \$675|jianzi\ voucher\ benefits\ \$675|jianzi\ voucher\ benefit\ for\ stepparents|jianzi\ voucher\ benefits\ for\ stepparents|jianzi\ voucher\ benefit\ for\ stepmothers|jianzi\ voucher\ benefits\ for\ stepmothers|jianzi\ voucher\ benefit\ for\ stepfathers|jianzi\ voucher\ benefits\ for\ stepfathers|jianzi\ voucher\ benefit\ for\ godparents|jianzi\ voucher\ benefits\ for\ godparents|jianzi\ voucher\ benefit\ for\ godmothers|jianzi\ voucher\ benefits\ for\ godmothers|jianzi\ voucher\ benefit\ for\ godfathers|jianzi\ voucher\ benefits\ for\ godfathers|jianzi\ voucher\ benefit\ for\ boyfriends|jianzi\ voucher\ benefits\ for\ boyfriends|jianzi\ voucher\ benefit\ for\ girlfriends|jianzi\ voucher\ benefits\ for\ girlfriends|jianzi\ voucher\ benefit\ marketplace|jianzi\ voucher\ benefits\ marketplace|jianzi\ voucher\ benefit\ store|jianzi\ voucher\ benefits\ store|jianzi\ voucher\ benefit\ shop|jianzi\ voucher\ benefits\ shop|jianzi\ voucher\ benefit\ catalog|jianzi\ voucher\ benefits\ catalog|jianzi\ voucher\ benefit\ catalogue|jianzi\ voucher\ benefits\ catalogue|jianzi\ voucher\ benefit\ directory|jianzi\ voucher\ benefits\ directory|jianzi\ voucher\ benefit\ guide|jianzi\ voucher\ benefits\ guide|jianzi\ voucher\ benefit\ handbook|jianzi\ voucher\ benefits\ handbook|jianzi\ voucher\ benefit\ every\ other\ month|jianzi\ voucher\ benefits\ every\ other\ month|jianzi\ voucher\ benefit\ every\ other\ year|jianzi\ voucher\ benefits\ every\ other\ year|jianzi\ voucher\ benefit\ every\ other\ week|jianzi\ voucher\ benefits\ every\ other\ week|jianzi\ voucher\ benefit\ twice\ weekly|jianzi\ voucher\ benefits\ twice\ weekly|jianzi\ voucher\ benefit\ twice\ monthly|jianzi\ voucher\ benefits\ twice\ monthly|jianzi\ voucher\ benefit\ twice\ yearly|jianzi\ voucher\ benefits\ twice\ yearly|jianzi\ voucher\ benefit\ once\ weekly|jianzi\ voucher\ benefits\ once\ weekly|jianzi\ voucher\ benefits\.\.\.|"jianzi\ voucher\ benefit"|"jianzi\ voucher\ benefits"|'jianzi\ voucher\ benefit'|'jianzi\ voucher\ benefits'|“jianzi\ voucher\ benefit”|“jianzi\ voucher\ benefits”|‘jianzi\ voucher\ benefit’|‘jianzi\ voucher\ benefits’|\[jianzi\ voucher\ benefit\]|\[jianzi\ voucher\ benefits\]|\{jianzi\ voucher\ benefit\}|\{jianzi\ voucher\ benefits\}|«jianzi\ voucher\ benefit»|«jianzi\ voucher\ benefits»|\(jianzi\ voucher\ benefit|\(jianzi\ voucher\ benefits|\[jianzi\ voucher\ benefit|\[jianzi\ voucher\ benefits|jianzi​\ voucher\ benefit|jianzi​\ voucher\ benefits|jianzi\ voucher\ bene​fit|jianzi\ voucher\ bene​fits|jianzi‌\ voucher\ benefit|jianzi‌\ voucher\ benefits|jianzi\ voucher\ bene‌fit|jianzi\ voucher\ bene‌fits|jianzi‍\ voucher\ benefit|jianzi‍\ voucher\ benefits|jianzi\ voucher\ bene‍fit|jianzi\ voucher\ bene‍fits|jianzi­\ voucher\ benefit|jianzi­\ voucher\ benefits|jianzi\ voucher\ bene­fit|jianzi\ voucher\ bene­fits|jianzi⁠\ voucher\ benefit|jianzi⁠\ voucher\ benefits|jianzi\ voucher\ bene⁠fit|jianzi\ voucher\ bene⁠fits|jianzi﻿\ voucher\ benefit|jianzi﻿\ voucher\ benefits|jianzi\ voucher\ bene﻿fit|jianzi\ voucher\ bene﻿fits|jianzi\ voucher\ benefit\ \&\ perks|jianzi\ voucher\ benefits\ \&\ perks|jianzi\ voucher\ benefit\ \+\ perks|jianzi\ voucher\ benefits\ \+\ perks|jianzi\ voucher\ benefit\ \&\ benefits|jianzi\ voucher\ benefits\ \&\ benefits|jianzi\ voucher\ benefit\ \+\ benefits|jianzi\ voucher\ benefits\ \+\ benefits|jianzi\ voucher\ benefit\ \&\ extras|jianzi\ voucher\ benefits\ \&\ extras|jianzi\ voucher\ benefit\ \+\ extras|jianzi\ voucher\ benefits\ \+\ extras|plus\ jianzi\ voucher\ benefit|plus\ jianzi\ voucher\ benefits|plus\ jianzi\ voucher\ benefit\ program|plus\ jianzi\ voucher\ benefits\ program|also\ jianzi\ voucher\ benefit|also\ jianzi\ voucher\ benefits|also\ jianzi\ voucher\ benefit\ program|also\ jianzi\ voucher\ benefits\ program|our\ jianzi\ voucher\ benefit\ scheme|our\ jianzi\ voucher\ benefits\ scheme|our\ jianzi\ voucher\ benefit\ perk|our\ jianzi\ voucher\ benefits\ perk|your\ jianzi\ voucher\ benefits\ program|your\ jianzi\ voucher\ benefits\ plan|your\ jianzi\ voucher\ benefit\ package|your\ jianzi\ voucher\ benefits\ package|your\ jianzi\ voucher\ benefit\ scheme|your\ jianzi\ voucher\ benefits\ scheme|your\ jianzi\ voucher\ benefit\ perk|your\ jianzi\ voucher\ benefits\ perk|the\ jianzi\ voucher\ benefits\ program|the\ jianzi\ voucher\ benefits\ scheme|the\ jianzi\ voucher\ benefits\ perk|a\ jianzi\ voucher\ benefits\ scheme|a\ jianzi\ voucher\ benefits\ perk|free\ jianzi\ voucher\ benefit\ package|free\ jianzi\ voucher\ benefits\ package|free\ jianzi\ voucher\ benefit\ scheme|free\ jianzi\ voucher\ benefits\ scheme|free\ jianzi\ voucher\ benefit\ perk|free\ jianzi\ voucher\ benefits\ perk|staff\ jianzi\ voucher\ benefits\ program|staff\ jianzi\ voucher\ benefit\ plan|staff\ jianzi\ voucher\ benefits\ plan|staff\ jianzi\ voucher\ benefit\ package|staff\ jianzi\ voucher\ benefits\ package|staff\ jianzi\ voucher\ benefit\ scheme|staff\ jianzi\ voucher\ benefits\ scheme|staff\ jianzi\ voucher\ benefit\ perk|staff\ jianzi\ voucher\ benefits\ perk|employee\ jianzi\ voucher\ benefits\ plan|employee\ jianzi\ voucher\ benefit\ package|employee\ jianzi\ voucher\ benefits\ package|employee\ jianzi\ voucher\ benefit\ scheme|employee\ jianzi\ voucher\ benefits\ scheme|employee\ jianzi\ voucher\ benefit\ perk|employee\ jianzi\ voucher\ benefits\ perk|monthly\ jianzi\ voucher\ benefit\ scheme|monthly\ jianzi\ voucher\ benefits\ scheme|monthly\ jianzi\ voucher\ benefit\ perk|monthly\ jianzi\ voucher\ benefits\ perk|annual\ jianzi\ voucher\ benefits\ program|annual\ jianzi\ voucher\ benefits\ plan|annual\ jianzi\ voucher\ benefits\ package|annual\ jianzi\ voucher\ benefit\ scheme|annual\ jianzi\ voucher\ benefits\ scheme|annual\ jianzi\ voucher\ benefit\ perk|annual\ jianzi\ voucher\ benefits\ perk|generous\ jianzi\ voucher\ benefits\ plan|generous\ jianzi\ voucher\ benefits\ package|generous\ jianzi\ voucher\ benefit\ scheme|generous\ jianzi\ voucher\ benefits\ scheme|generous\ jianzi\ voucher\ benefit\ perk|generous\ jianzi\ voucher\ benefits\ perk|paid\ jianzi\ voucher\ benefit\ program|paid\ jianzi\ voucher\ benefits\ program|paid\ jianzi\ voucher\ benefit\ plan|paid\ jianzi\ voucher\ benefits\ plan|paid\ jianzi\ voucher\ benefit\ package|paid\ jianzi\ voucher\ benefits\ package|paid\ jianzi\ voucher\ benefit\ scheme|paid\ jianzi\ voucher\ benefits\ scheme|paid\ jianzi\ voucher\ benefit\ perk|paid\ jianzi\ voucher\ benefits\ perk|includes\ jianzi\ voucher\ benefits\ program|includes\ jianzi\ voucher\ benefit\ plan|includes\ jianzi\ voucher\ benefits\ plan|includes\ jianzi\ voucher\ benefit\ package|includes\ jianzi\ voucher\ benefits\ package|includes\ jianzi\ voucher\ benefit\ scheme|includes\ jianzi\ voucher\ benefits\ scheme|includes\ jianzi\ voucher\ benefit\ perk|includes\ jianzi\ voucher\ benefits\ perk|with\ jianzi\ voucher\ benefit\ program|with\ jianzi\ voucher\ benefits\ program|with\ jianzi\ voucher\ benefit\ plan|with\ jianzi\ voucher\ benefits\ plan|with\ jianzi\ voucher\ benefit\ package|with\ jianzi\ voucher\ benefits\ package|with\ jianzi\ voucher\ benefit\ scheme|with\ jianzi\ voucher\ benefits\ scheme|with\ jianzi\ voucher\ benefit\ perk|with\ jianzi\ voucher\ benefits\ perk|jianzi\ voucher\ benefit\ for\ fiances|jianzi\ voucher\ benefits\ for\ fiances|jianzi\ voucher\ benefit\ for\ fiancees|jianzi\ voucher\ benefits\ for\ fiancees|jianzi\ voucher\ benefit\ for\ roommates|jianzi\ voucher\ benefits\ for\ roommates|jianzi\ voucher\ benefit\ for\ housemates|jianzi\ voucher\ benefits\ for\ housemates|jianzi\ voucher\ benefit\ for\ neighbors|jianzi\ voucher\ benefits\ for\ neighbors|jianzi\ voucher\ benefit\ for\ neighbours|jianzi\ voucher\ benefits\ for\ neighbours|jianzi\ voucher\ benefit\ for\ guests|jianzi\ voucher\ benefits\ for\ guests|jianzi\ voucher\ benefit\ for\ visitors|jianzi\ voucher\ benefits\ for\ visitors|jianzi\ voucher\ benefit\ lounge|jianzi\ voucher\ benefits\ lounge|jianzi\ voucher\ benefit\ room|jianzi\ voucher\ benefits\ room|jianzi\ voucher\ benefit\ space|jianzi\ voucher\ benefits\ space|jianzi\ voucher\ benefit\ area|jianzi\ voucher\ benefits\ area|jianzi\ voucher\ benefit\ zone|jianzi\ voucher\ benefits\ zone|jianzi\ voucher\ benefit\ corner|jianzi\ voucher\ benefits\ corner|jianzi\ voucher\ benefit\ hub|jianzi\ voucher\ benefits\ hub|jianzi\ voucher\ benefit\ club|jianzi\ voucher\ benefits\ club|jianzi\ voucher\ benefit\ \$4000|jianzi\ voucher\ benefits\ \$4000|jianzi\ voucher\ benefit\ worth\ \$4000|jianzi\ voucher\ benefits\ worth\ \$4000|jianzi\ voucher\ benefit\ up\ to\ \$4000|jianzi\ voucher\ benefits\ up\ to\ \$4000|jianzi\ voucher\ benefit\ \$725|jianzi\ voucher\ benefits\ \$725|jianzi\ voucher\ benefit\ \$775|jianzi\ voucher\ benefits\ \$775|jianzi\ voucher\ benefit\ every\ fortnight|jianzi\ voucher\ benefits\ every\ fortnight|jianzi\ voucher\ benefit\ fortnightly|jianzi\ voucher\ benefits\ fortnightly|jianzi\ voucher\ benefit\ biweekly|jianzi\ voucher\ benefits\ biweekly|jianzi\ voucher\ benefit\ every\ two\ weeks|jianzi\ voucher\ benefits\ every\ two\ weeks|jianzi\ voucher\ benefit\ every\ two\ months|jianzi\ voucher\ benefits\ every\ two\ months|jianzi\ voucher\ benefit\~|jianzi\ voucher\ benefits\~|jianzi\ voucher\ benefit\*|jianzi\ voucher\ benefits\*|jianzi\ voucher\ benefit\ for\ landlords|jianzi\ voucher\ benefits\ for\ landlords|jianzi\ voucher\ benefit\ for\ landladies|jianzi\ voucher\ benefits\ for\ landladies|jianzi\ voucher\ benefit\ for\ tenants|jianzi\ voucher\ benefits\ for\ tenants|jianzi\ voucher\ benefit\ for\ renters|jianzi\ voucher\ benefits\ for\ renters|jianzi\ voucher\ benefit\ for\ homeowners|jianzi\ voucher\ benefits\ for\ homeowners|jianzi\ voucher\ benefit\ for\ residents|jianzi\ voucher\ benefits\ for\ residents|jianzi\ voucher\ benefit\ for\ occupants|jianzi\ voucher\ benefits\ for\ occupants|jianzi\ voucher\ benefit\ for\ dwellers|jianzi\ voucher\ benefits\ for\ dwellers|jianzi\ voucher\ benefit\ for\ lodgers|jianzi\ voucher\ benefits\ for\ lodgers|jianzi\ voucher\ benefit\ for\ boarders|jianzi\ voucher\ benefits\ for\ boarders|jianzi\ voucher\ benefit\ arena|jianzi\ voucher\ benefits\ arena|jianzi\ voucher\ benefit\ stadium|jianzi\ voucher\ benefits\ stadium|jianzi\ voucher\ benefit\ venue|jianzi\ voucher\ benefits\ venue|jianzi\ voucher\ benefit\ campus|jianzi\ voucher\ benefits\ campus|jianzi\ voucher\ benefit\ facility|jianzi\ voucher\ benefits\ facility|jianzi\ voucher\ benefit\ complex|jianzi\ voucher\ benefits\ complex|jianzi\ voucher\ benefit\ pavilion|jianzi\ voucher\ benefits\ pavilion|jianzi\ voucher\ benefit\ terrace|jianzi\ voucher\ benefits\ terrace|jianzi\ voucher\ benefit\ balcony|jianzi\ voucher\ benefits\ balcony|jianzi\ voucher\ benefit\ deck|jianzi\ voucher\ benefits\ deck|jianzi\ voucher\ benefit\ patio|jianzi\ voucher\ benefits\ patio|jianzi\ voucher\ benefit\ \$4500|jianzi\ voucher\ benefits\ \$4500|jianzi\ voucher\ benefit\ worth\ \$4500|jianzi\ voucher\ benefits\ worth\ \$4500|jianzi\ voucher\ benefit\ up\ to\ \$4500|jianzi\ voucher\ benefits\ up\ to\ \$4500|jianzi\ voucher\ benefit\ \$825|jianzi\ voucher\ benefits\ \$825|jianzi\ voucher\ benefit\ \$875|jianzi\ voucher\ benefits\ \$875|jianzi\ voucher\ benefit\ each\ quarter|jianzi\ voucher\ benefits\ each\ quarter|jianzi\ voucher\ benefit\ per\ quarter|jianzi\ voucher\ benefits\ per\ quarter|jianzi\ voucher\ benefit\ every\ semester|jianzi\ voucher\ benefits\ every\ semester|jianzi\ voucher\ benefit\ each\ semester|jianzi\ voucher\ benefits\ each\ semester|jianzi\ voucher\ benefit\ per\ semester|jianzi\ voucher\ benefits\ per\ semester|jianzi\ voucher\ benefit\ every\ trimester|jianzi\ voucher\ benefits\ every\ trimester|jianzi\ voucher\ benefit\^|jianzi\ voucher\ benefits\^|jianzi\ voucher\ benefit\#|jianzi\ voucher\ benefits\#|jianzi\ voucher\ benefit@|jianzi\ voucher\ benefits@|•jianzi\ voucher\ benefit|•jianzi\ voucher\ benefits|\*\ jianzi\ voucher\ benefit|\*\ jianzi\ voucher\ benefits|>\ jianzi\ voucher\ benefit|>\ jianzi\ voucher\ benefits|—\ jianzi\ voucher\ benefit|—\ jianzi\ voucher\ benefits|–\ jianzi\ voucher\ benefit|–\ jianzi\ voucher\ benefits|enjoy\ jianzi\ voucher\ benefit|enjoy\ jianzi\ voucher\ benefits|enjoy\ jianzi\ voucher\ benefit\ program|enjoy\ jianzi\ voucher\ benefits\ program|get\ jianzi\ voucher\ benefit|get\ jianzi\ voucher\ benefits|get\ jianzi\ voucher\ benefit\ program|get\ jianzi\ voucher\ benefits\ program|receive\ jianzi\ voucher\ benefit|receive\ jianzi\ voucher\ benefits|receive\ jianzi\ voucher\ benefit\ program|receive\ jianzi\ voucher\ benefits\ program|offering\ jianzi\ voucher\ benefit|offering\ jianzi\ voucher\ benefits|offering\ jianzi\ voucher\ benefit\ program|offering\ jianzi\ voucher\ benefits\ program|providing\ jianzi\ voucher\ benefit|providing\ jianzi\ voucher\ benefits|providing\ jianzi\ voucher\ benefit\ program|providing\ jianzi\ voucher\ benefits\ program|featuring\ jianzi\ voucher\ benefit|featuring\ jianzi\ voucher\ benefits|featuring\ jianzi\ voucher\ benefit\ program|featuring\ jianzi\ voucher\ benefits\ program|jianzi\ voucher\ benefit\ \&\ rewards|jianzi\ voucher\ benefits\ \&\ rewards|jianzi\ voucher\ benefit\ \+\ rewards|jianzi\ voucher\ benefits\ \+\ rewards|jianzi\ voucher\ benefit\ \&\ savings|jianzi\ voucher\ benefits\ \&\ savings|jianzi\ voucher\ benefit\ \+\ savings|jianzi\ voucher\ benefits\ \+\ savings|jianzi\ voucher\ benefit\ \&\ discounts|jianzi\ voucher\ benefits\ \&\ discounts|jianzi\ voucher\ benefit\ \+\ discounts|jianzi\ voucher\ benefits\ \+\ discounts|‹jianzi\ voucher\ benefit›|‹jianzi\ voucher\ benefits›|„jianzi\ voucher\ benefit“|„jianzi\ voucher\ benefits“|〈jianzi\ voucher\ benefit〉|〈jianzi\ voucher\ benefits〉|​jianzi\ voucher\ benefit|​jianzi\ voucher\ benefits|jianzi\ voucher\ benefit​|jianzi\ voucher\ benefits​|⁠jianzi\ voucher\ benefit|⁠jianzi\ voucher\ benefits|jianzi\ voucher\ benefit⁠|jianzi\ voucher\ benefits⁠|﻿jianzi\ voucher\ benefit|﻿jianzi\ voucher\ benefits|jianzi\ voucher\ benefit﻿|jianzi\ voucher\ benefits﻿|great\ jianzi\ voucher\ benefit|great\ jianzi\ voucher\ benefits|great\ jianzi\ voucher\ benefit\ program|discounted\ jianzi\ voucher\ benefit|discounted\ jianzi\ voucher\ benefits|discounted\ jianzi\ voucher\ benefit\ program|employer\-paid\ jianzi\ voucher\ benefit|employer\-paid\ jianzi\ voucher\ benefits|employer\-paid\ jianzi\ voucher\ benefit\ program|company\-paid\ jianzi\ voucher\ benefit|company\-paid\ jianzi\ voucher\ benefits|company\-paid\ jianzi\ voucher\ benefit\ program|exclusive\ jianzi\ voucher\ benefit|exclusive\ jianzi\ voucher\ benefits|exclusive\ jianzi\ voucher\ benefit\ program|premium\ jianzi\ voucher\ benefit|premium\ jianzi\ voucher\ benefits|premium\ jianzi\ voucher\ benefit\ program|jianzi\ voucher\ benefit\ after\ probation|jianzi\ voucher\ benefits\ after\ probation|jianzi\ voucher\ benefit\ for\ part\-time\ employees|jianzi\ voucher\ benefits\ for\ part\-time\ employees|jianzi\ voucher\ benefit\ for\ full\-time\ employees|jianzi\ voucher\ benefits\ for\ full\-time\ employees|jianzi\ voucher\ benefit\?\?|jianzi\ voucher\ benefits\?\?|jianzi\ voucher\ benefits!\?|jianzi\ voucher\ benefit\ for\ customers|jianzi\ voucher\ benefits\ for\ customers|jianzi\ voucher\ benefit\ for\ clients|jianzi\ voucher\ benefits\ for\ clients|jianzi\ voucher\ benefits\ for\ members|jianzi\ voucher\ benefit\ for\ subscribers|jianzi\ voucher\ benefits\ for\ subscribers|jianzi\ voucher\ benefit\ for\ patrons|jianzi\ voucher\ benefits\ for\ patrons|jianzi\ voucher\ benefit\ for\ shoppers|jianzi\ voucher\ benefits\ for\ shoppers|jianzi\ voucher\ benefit\ for\ buyers|jianzi\ voucher\ benefits\ for\ buyers|jianzi\ voucher\ benefit\ for\ users|jianzi\ voucher\ benefits\ for\ users|jianzi\ voucher\ benefit\ studio|jianzi\ voucher\ benefits\ studio|jianzi\ voucher\ benefit\ gymnasium|jianzi\ voucher\ benefits\ gymnasium|jianzi\ voucher\ benefit\ courtyard|jianzi\ voucher\ benefits\ courtyard|jianzi\ voucher\ benefit\ garden|jianzi\ voucher\ benefits\ garden|jianzi\ voucher\ benefit\ rooftop|jianzi\ voucher\ benefits\ rooftop|jianzi\ voucher\ benefit\ clubhouse|jianzi\ voucher\ benefits\ clubhouse|jianzi\ voucher\ benefit\ lodge|jianzi\ voucher\ benefits\ lodge|jianzi\ voucher\ benefit\ resort|jianzi\ voucher\ benefits\ resort|jianzi\ voucher\ benefit\ \$5000|jianzi\ voucher\ benefits\ \$5000|jianzi\ voucher\ benefit\ worth\ \$5000|jianzi\ voucher\ benefits\ worth\ \$5000|jianzi\ voucher\ benefit\ up\ to\ \$5000|jianzi\ voucher\ benefits\ up\ to\ \$5000|jianzi\ voucher\ benefit\ \$925|jianzi\ voucher\ benefits\ \$925|jianzi\ voucher\ benefit\ \$975|jianzi\ voucher\ benefits\ \$975|jianzi\ voucher\ benefit\ per\ annum|jianzi\ voucher\ benefits\ per\ annum|jianzi\ voucher\ benefit\ each\ trimester|jianzi\ voucher\ benefits\ each\ trimester|jianzi\ voucher\ benefit\ per\ trimester|jianzi\ voucher\ benefits\ per\ trimester|jianzi\ voucher\ benefit\ every\ academic\ year|jianzi\ voucher\ benefits\ every\ academic\ year|jianzi\ voucher\ benefit\ each\ academic\ year|jianzi\ voucher\ benefits\ each\ academic\ year|claim\ jianzi\ voucher\ benefit|claim\ jianzi\ voucher\ benefits|redeem\ jianzi\ voucher\ benefit|redeem\ jianzi\ voucher\ benefits|unlock\ jianzi\ voucher\ benefit|unlock\ jianzi\ voucher\ benefits|access\ jianzi\ voucher\ benefit|access\ jianzi\ voucher\ benefits|explore\ jianzi\ voucher\ benefit|explore\ jianzi\ voucher\ benefits|discover\ jianzi\ voucher\ benefit|discover\ jianzi\ voucher\ benefits|jianzi\ voucher\ benefit\ \&\ bonuses|jianzi\ voucher\ benefits\ \&\ bonuses|jianzi\ voucher\ benefit\ \+\ bonuses|jianzi\ voucher\ benefits\ \+\ bonuses|jianzi\ voucher\ benefit\ \&\ offers|jianzi\ voucher\ benefits\ \&\ offers|jianzi\ voucher\ benefit\ \+\ offers|jianzi\ voucher\ benefits\ \+\ offers|jianzi\ voucher\ benefit\ \&\ deals|jianzi\ voucher\ benefits\ \&\ deals|jianzi\ voucher\ benefit\ \+\ deals|jianzi\ voucher\ benefits\ \+\ deals|《jianzi\ voucher\ benefit》|《jianzi\ voucher\ benefits》|「jianzi\ voucher\ benefit」|「jianzi\ voucher\ benefits」|【jianzi\ voucher\ benefit】|【jianzi\ voucher\ benefits】|jianzi\ voucher\ benefit%|jianzi\ voucher\ benefits%|amazing\ jianzi\ voucher\ benefit|amazing\ jianzi\ voucher\ benefits|amazing\ jianzi\ voucher\ benefit\ program|wonderful\ jianzi\ voucher\ benefit|wonderful\ jianzi\ voucher\ benefits|wonderful\ jianzi\ voucher\ benefit\ program|outstanding\ jianzi\ voucher\ benefit|outstanding\ jianzi\ voucher\ benefits|outstanding\ jianzi\ voucher\ benefit\ program|exceptional\ jianzi\ voucher\ benefit|exceptional\ jianzi\ voucher\ benefits|exceptional\ jianzi\ voucher\ benefit\ program|special\ jianzi\ voucher\ benefit|special\ jianzi\ voucher\ benefits|special\ jianzi\ voucher\ benefit\ program|unique\ jianzi\ voucher\ benefit|unique\ jianzi\ voucher\ benefits|unique\ jianzi\ voucher\ benefit\ program|\$200\ jianzi\ voucher\ benefit|\$200\ jianzi\ voucher\ benefits|\$500\ jianzi\ voucher\ benefit|\$500\ jianzi\ voucher\ benefits|jianzi\ voucher\ benefit\ up\ to\ \$500|jianzi\ voucher\ benefits\ up\ to\ \$500|jianzi\ voucher\ benefit\ on\ fridays|jianzi\ voucher\ benefits\ on\ fridays|jianzi\ voucher\ benefit\ on\ weekends|jianzi\ voucher\ benefits\ on\ weekends|jianzi\ voucher\ benefit\ every\ friday|jianzi\ voucher\ benefit\ each\ friday|jianzi\ voucher\ benefit\ for\ athletes|jianzi\ voucher\ benefits\ for\ athletes|jianzi\ voucher\ benefit\ for\ players|jianzi\ voucher\ benefits\ for\ players|jianzi\ voucher\ benefit\ for\ coaches|jianzi\ voucher\ benefits\ for\ coaches|jianzi\ voucher\ benefit\ for\ referees|jianzi\ voucher\ benefits\ for\ referees|jianzi\ voucher\ benefit\ for\ spectators|jianzi\ voucher\ benefits\ for\ spectators|jianzi\ voucher\ benefit\ for\ fans|jianzi\ voucher\ benefits\ for\ fans|jianzi\ voucher\ benefit\ for\ supporters|jianzi\ voucher\ benefits\ for\ supporters|jianzi\ voucher\ benefit\ field|jianzi\ voucher\ benefits\ field|jianzi\ voucher\ benefit\ court|jianzi\ voucher\ benefits\ court|jianzi\ voucher\ benefit\ pitch|jianzi\ voucher\ benefits\ pitch|jianzi\ voucher\ benefit\ rink|jianzi\ voucher\ benefits\ rink|jianzi\ voucher\ benefit\ pool|jianzi\ voucher\ benefits\ pool|jianzi\ voucher\ benefit\ track|jianzi\ voucher\ benefits\ track|jianzi\ voucher\ benefit\ trail|jianzi\ voucher\ benefits\ trail|jianzi\ voucher\ benefit\ beach|jianzi\ voucher\ benefits\ beach|jianzi\ voucher\ benefit\ \$5500|jianzi\ voucher\ benefits\ \$5500|jianzi\ voucher\ benefit\ worth\ \$5500|jianzi\ voucher\ benefits\ worth\ \$5500|jianzi\ voucher\ benefit\ up\ to\ \$5500|jianzi\ voucher\ benefits\ up\ to\ \$5500|jianzi\ voucher\ benefit\ \$1025|jianzi\ voucher\ benefits\ \$1025|jianzi\ voucher\ benefit\ \$1075|jianzi\ voucher\ benefits\ \$1075|jianzi\ voucher\ benefit\ each\ season|jianzi\ voucher\ benefits\ each\ season|jianzi\ voucher\ benefit\ per\ season|jianzi\ voucher\ benefits\ per\ season|jianzi\ voucher\ benefit\ every\ term|jianzi\ voucher\ benefits\ every\ term|jianzi\ voucher\ benefit\ each\ term|jianzi\ voucher\ benefits\ each\ term|jianzi\ voucher\ benefit\ per\ term|jianzi\ voucher\ benefits\ per\ term|join\ jianzi\ voucher\ benefit|join\ jianzi\ voucher\ benefits|try\ jianzi\ voucher\ benefit|try\ jianzi\ voucher\ benefits|book\ jianzi\ voucher\ benefit|book\ jianzi\ voucher\ benefits|reserve\ jianzi\ voucher\ benefit|reserve\ jianzi\ voucher\ benefits|schedule\ jianzi\ voucher\ benefit|schedule\ jianzi\ voucher\ benefits|attend\ jianzi\ voucher\ benefit|attend\ jianzi\ voucher\ benefits|jianzi\ voucher\ benefit\ \&\ prizes|jianzi\ voucher\ benefits\ \&\ prizes|jianzi\ voucher\ benefit\ \+\ prizes|jianzi\ voucher\ benefits\ \+\ prizes|jianzi\ voucher\ benefit\ \&\ gifts|jianzi\ voucher\ benefits\ \&\ gifts|jianzi\ voucher\ benefit\ \+\ gifts|jianzi\ voucher\ benefits\ \+\ gifts|jianzi\ voucher\ benefit\ \&\ treats|jianzi\ voucher\ benefits\ \&\ treats|jianzi\ voucher\ benefit\ \+\ treats|jianzi\ voucher\ benefits\ \+\ treats|〔jianzi\ voucher\ benefit〕|〔jianzi\ voucher\ benefits〕|『jianzi\ voucher\ benefit』|『jianzi\ voucher\ benefits』|jianzi\ voucher\ benefit_|jianzi\ voucher\ benefits_|jianzi\ voucher\ benefit>|jianzi\ voucher\ benefits>|our\ weekly\ jianzi\ voucher\ benefit|our\ weekly\ jianzi\ voucher\ benefits|our\ monthly\ jianzi\ voucher\ benefit|our\ monthly\ jianzi\ voucher\ benefits|jianzi\ voucher\ benefits\ of\ \$75|weekly\ jianzi\ voucher\ benefits\ package|jianzi\ voucher\ benefit\ for\ casual\ staff|jianzi\ voucher\ benefits\ for\ casual\ staff|jianzi\ voucher\ benefit\ for\ agency\ staff|jianzi\ voucher\ benefits\ for\ agency\ staff|jianzi\ voucher\ benefit\ for\ associates|jianzi\ voucher\ benefits\ for\ associates|jianzi\ voucher\ benefit\ for\ consultants|jianzi\ voucher\ benefits\ for\ consultants|jianzi\ voucher\ benefit\ for\ bar\ staff|jianzi\ voucher\ benefits\ for\ bar\ staff|jianzi\ voucher\ benefit\ for\ leadership|jianzi\ voucher\ benefits\ for\ leadership|jianzi\ voucher\ benefit\ for\ supervisors|jianzi\ voucher\ benefits\ for\ supervisors|jianzi\ voucher\ benefit\ of\ 200\ dollars|jianzi\ voucher\ benefits\ of\ 200\ dollars|jianzi\ voucher\ benefit\ for\ employees\ only|jianzi\ voucher\ benefits\ for\ employees\ only|jianzi\ voucher\ benefit\ up\ to\ \$50|jianzi\ voucher\ benefits\ up\ to\ \$50|jianzi\ voucher\ benefit\ \$50|jianzi\ voucher\ benefits\ \$50|jianzi\ voucher\ benefit\ \-\ free|jianzi\ voucher\ benefits\ \-\ free|jianzi\ voucher\ benefit\ starting\ now|jianzi\ voucher\ benefits\ starting\ now|unlimited\ jianzi\ voucher\ benefit|unlimited\ jianzi\ voucher\ benefits|unlimited\ jianzi\ voucher\ benefit\ program|full\ jianzi\ voucher\ benefit|full\ jianzi\ voucher\ benefits|full\ jianzi\ voucher\ benefit\ program|comprehensive\ jianzi\ voucher\ benefit|comprehensive\ jianzi\ voucher\ benefits|comprehensive\ jianzi\ voucher\ benefit\ program|onsite\ jianzi\ voucher\ benefit|onsite\ jianzi\ voucher\ benefits|onsite\ jianzi\ voucher\ benefit\ program|on\-site\ jianzi\ voucher\ benefit|on\-site\ jianzi\ voucher\ benefits|on\-site\ jianzi\ voucher\ benefit\ program|jianzi\ voucher\ benefit\ programme|jianzi\ voucher\ benefits\ programme|jianzi\ voucher\ benefit\ programmes|jianzi\ voucher\ benefit\ \(annual\)|jianzi\ voucher\ benefits\ \(annual\)|jianzi\ voucher\ benefit\ covered|jianzi\ voucher\ benefits\ covered|jianzi\ voucher\ benefit\ upon\ joining|jianzi\ voucher\ benefits\ upon\ joining|jianzi\ voucher\ benefit\ on\ joining|jianzi\ voucher\ benefit\ when\ you\ join|jianzi\ voucher\ benefit\ program:|jianzi\ voucher\ benefit\ program\?|jianzi\ voucher\ benefits\ program:|\*\*jianzi\ voucher\ benefit\ program\*\*|\*jianzi\ voucher\ benefit\ program\*|jianzi\ voucher\ benefit\ deals|jianzi\ voucher\ benefit\ offers|jianzi\ voucher\ benefits\ deals|jianzi\ voucher\ benefits\ offers|jianzi\ voucher\ benefit\ included\?|jianzi\ voucher\ benefits\ included\?|jianzi\ voucher\ benefit\ guaranteed|jianzi\ voucher\ benefits\ guaranteed|jianzi\ voucher\ benefit\ on\ us|jianzi\ voucher\ benefits\ on\ us|jianzi\ voucher\ benefit\ too|jianzi\ voucher\ benefits\ too|jianzi\ voucher\ benefit\ in\ pay|jianzi\ voucher\ benefits\ in\ pay|jianzi\ voucher\ benefit\ \(level\ 2\)|jianzi\ voucher\ benefits\ \(level\ 2\)|jianzi\ voucher\ benefit\ level\ 2|jianzi\ voucher\ benefits\ level\ 2|jianzi\ voucher\ benefit\ \(level\ 3\)|jianzi\ voucher\ benefit\ level\ 3|jianzi\ voucher\ benefit\ \(optional\)|jianzi\ voucher\ benefits\ \(optional\)|jianzi\ voucher\ benefit\ \(voluntary\)|jianzi\ voucher\ benefits\ \(voluntary\)|jianzi\ voucher\ benefit\ \(elective\)|jianzi\ voucher\ benefits\ \(elective\)|jianzi\ voucher\ benefit\ \(extra\)|jianzi\ voucher\ benefits\ \(extra\)|jianzi\ voucher\ benefit\ \(bonus\)|jianzi\ voucher\ benefits\ \(bonus\)|jianzi\ voucher\ benefit\ \(additional\)|jianzi\ voucher\ benefits\ \(additional\)|jianzi\ voucher\ benefit\ \(available\)|jianzi\ voucher\ benefits\ \(available\)|jianzi\ voucher\ benefit\ \(offered\)|jianzi\ voucher\ benefits\ \(offered\)|jianzi\ voucher\ benefit\ \(provided\)|jianzi\ voucher\ benefits\ \(provided\)|jianzi\ voucher\ benefit\ \(complimentary\)|jianzi\ voucher\ benefits\ \(complimentary\)|jianzi\ voucher\ benefit\ \(free\ of\ charge\)|jianzi\ voucher\ benefits\ \(free\ of\ charge\)|jianzi\ voucher\ benefit\ \(at\ no\ cost\)|jianzi\ voucher\ benefits\ \(at\ no\ cost\)|jianzi\ voucher\ benefit\ \(where\ applicable\)|jianzi\ voucher\ benefits\ \(where\ applicable\)|jianzi\ voucher\ benefit\ \(subject\ to\ availability\)|jianzi\ voucher\ benefits\ \(subject\ to\ availability\)|jianzi\ voucher\ benefit\ \(terms\ apply\)|jianzi\ voucher\ benefits\ \(terms\ apply\)|jianzi\ voucher\ benefit\ optional|jianzi\ voucher\ benefits\ optional|optional\ jianzi\ voucher\ benefit|optional\ jianzi\ voucher\ benefits|jianzi\ voucher\ optional\ benefit|jianzi\ voucher\ optional\ benefits|jianzi\ voucher\ benefit\ as\ an\ extra|jianzi\ voucher\ benefits\ as\ an\ extra|jianzi\ voucher\ benefit\ as\ a\ bonus|jianzi\ voucher\ benefits\ as\ a\ bonus|jianzi\ voucher\ benefit\ where\ applicable|jianzi\ voucher\ benefits\ where\ applicable|jianzi\ voucher\ benefit\ subject\ to\ availability|jianzi\ voucher\ benefits\ subject\ to\ availability|jianzi\ voucher\ benefit\ terms\ apply|jianzi\ voucher\ benefits\ terms\ apply|jianzi\ voucher\ benefit\ at\ no\ extra\ cost|jianzi\ voucher\ benefits\ at\ no\ extra\ cost|jianzi\ voucher\ benefit\ free\ of\ charge|jianzi\ voucher\ benefits\ free\ of\ charge)[.!)]?$/.test(x));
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
