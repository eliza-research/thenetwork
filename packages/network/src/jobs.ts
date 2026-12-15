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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:surfing\ credit\ benefit|surfing\ credit\ benefit\ program|surfing\ credit\ provided\ benefit|surfing\ credit\ allowance\ benefit|surfing\ credit\ stipend\ benefit|surfing\ credit\ coverage\ benefit|surfing\ credit\ perk\ benefit\ program|surfing\ credit\ access\ benefit\ program|surfing\ credit\ benefit\ provided|employee\ surfing\ credit\ benefit|surfing\ credit\ benefit\ program\ provided|surfing\ credit\ benefits|surfing\ credit\ benefit\ included|surfing\ credit\ benefit\ package|includes\ surfing\ credit\ benefit|free\ surfing\ credit\ benefit|surfing\ credit\ benefit\-program|surfing\-credit\ benefit\-program|surfing\ credit\ benefit\ plan|surfing\ credit\ benefit\ offered|surfing\ credit\ benefits\ program|surfing\ credit\-benefit|surfing\-credit\ benefit|surfing\-credit\-benefit|surfing\ credit\-benefit\ program|surfing\ credit\ benefits\ package|employee\ surfing\ credit\ benefits|surfing\ credit\ benefits\ included|surfing\-credit\ benefits|surfing\ credit\ benefits\ plan|surfing\ credit\ benefits\ offered|includes\ surfing\ credit\ benefits|free\ surfing\ credit\ benefits|a\ surfing\ credit\ benefit|the\ surfing\ credit\ benefit|\(surfing\ credit\ benefit\)|surfing\ credit\ benefit\?|surfing\ credit\ benefit:|surfing\ credit\ benefits\ program\ provided|surfing–credit\ benefit|a\ surfing\ credit\ benefits|the\ surfing\ credit\ benefits|free\ surfing\ credit\ benefits\ program|includes\ surfing\ credit\ benefit\ program|free\ surfing\ credit\ benefit\ program|surfing\ credit\ benefit\ available|surfing\ credit\ benefits\ available|employee\ surfing\ credit\ benefits\ program|our\ surfing\ credit\ benefit|with\ surfing\ credit\ benefit|surfing\ credit–benefit|surfing\ credit\ benefit\ for\ employees|surfing\ credit\ benefits\ for\ employees|surfing\ credit\ benefit\ for\ all\ employees|surfing\ credit\ benefit\ for\ staff|surfing\ credit\ benefits\ for\ staff|surfing\ credit\ benefit\ for\ all\ staff|surfing\ credit\ benefits\ for\ all\ staff|surfing—credit\ benefit|surfing\ credit—benefit|surfing—credit\ benefits|surfing\ credit—benefits|surfing–credit\ benefits|surfing\ credit–benefits|surfing\ credit\-benefits|surfing\-credit\-benefits|surfing\ credit\-benefits\ program|surfing\-credit\ benefits\ program|surfing\ credit\ benefits\ for\ all\ employees|surfing\-credit\ benefit\ program|surfing\-credit\ benefit\ plan|surfing\-credit\ benefits\ plan|surfing\ credit\ benefit\ programs|surfing\ credit\ benefits\ programs|surfing\ credit\ benefits\-program|surfing–credit\ benefit\ program|surfing—credit\ benefit\ program|a\ surfing\ credit\ benefit\ program|the\ surfing\ credit\ benefit\ program|a\ surfing\ credit\ benefits\ program|surfing–credit–benefit|surfing–credit–benefits|surfing—credit—benefit|surfing\ credit\ benefit\ for\ team|surfing\ credit\ benefits\ for\ team|surfing\ credit\ benefit\ for\ the\ team|surfing\ credit\ benefits\ for\ the\ team|including\ surfing\ credit\ benefit|including\ surfing\ credit\ benefits|includes\ a\ surfing\ credit\ benefit|includes\ the\ surfing\ credit\ benefit|including\ a\ surfing\ credit\ benefit|including\ the\ surfing\ credit\ benefit|your\ surfing\ credit\ benefit|surfing\ credit\ benefit\ packages|surfing\ credit\ benefit\ plans|surfing\ credit\ benefits\ packages|surfing\ credit\ benefits\ plans|surfing\ credit\ benefit\ for\ everyone|surfing\ credit\ benefits\ for\ everyone|surfing\ credit\ benefit\ for\ members|surfing\ credit\ benefit\ for\ workers|surfing—credit—benefits|surfing\ credit\ benefit\ for\ team\ members|surfing\ credit\ benefits\ for\ team\ members|surfing\ credit\ benefit\ for\ colleagues|surfing\ credit\ benefits\ for\ colleagues|surfing\ credit\ benefit\ for\ teammates|surfing\ credit\ benefits\ for\ teammates|surfing\ credit\ benefits\ for\ workers|surfing\ credit\ benefit\ for\ all\ workers|surfing\ credit\ benefit\ for\ personnel|surfing\ credit\ benefits\ for\ personnel|surfing\ credit\ benefits\ for\ all\ workers|surfing\ credit\ benefit\ for\ all\ teammates|surfing\ credit\ benefit\ for\ all\ personnel|surfing\ credit\ benefits\ for\ all\ members|surfing\ credit\ benefit\ for\ all\ members|surfing\ credit\ benefit\ program\ for\ employees|surfing\ credit\ benefits\ program\ for\ employees|surfing\ credit\ benefit\ plan\ for\ staff|surfing\ credit\ benefits\ plan\ for\ staff|surfing\ credit\ benefit\ program\ for\ staff|surfing\ credit\ benefit\ plan\ for\ employees|surfing\ credit\ benefits\ program\ for\ staff|surfing\ credit\ benefits\ plan\ for\ employees|surfing\ credit\ benefit\ for\ our\ staff|surfing\ credit\ benefits\ for\ our\ staff|surfing\ credit\ benefit\ for\ our\ team|surfing\ credit\ benefits\ for\ our\ team|surfing\ credit\ benefit\ for\ our\ employees|employee\ surfing\ credit\ benefit\ program|employee\ surfing\ credit\ benefit\ plan|employees\ surfing\ credit\ benefit\ program|staff\ surfing\ credit\ benefit\ program|monthly\ surfing\ credit\ benefit|monthly\ surfing\ credit\ benefits|monthly\ surfing\ credit\ benefit\ program|monthly\ surfing\ credit\ benefits\ program|monthly\ surfing\ credit\ benefit\ plan|monthly\ surfing\ credit\ benefits\ plan|free\ surfing\ credit\ benefit\ plan|free\ surfing\ credit\ benefits\ plan|surfing\ credit\ benefit\ plan\ provided|surfing\ credit\ benefits\ plan\ provided|surfing\ credit\ benefit\ package\ provided|our\ surfing\ credit\ benefits|surfing\-credit\ benefit\ for\ staff|surfing\-credit\ benefits\ for\ staff|surfing\-credit\ benefit\ for\ employees|surfing\-credit\ benefit\ for\ team|surfing\-credit\ benefit\ for\ all\ employees|surfing\-credit\ benefit\ for\ all\ staff|surfing\ credit\ benefit\ for\ contractors|surfing\ credit\ benefits\ for\ contractors|surfing\ credit\ benefit\ scheme|surfing\ credit\ benefits\ scheme|a\ surfing\-credit\-benefit|a\ surfing\-credit\ benefit|a\ surfing\ credit\-benefit|the\ surfing\-credit\-benefit|the\ surfing\-credit\ benefits|the\ surfing\ credit\-benefits|the\ surfing\-credit\-benefits|surfing\-credit\ benefits\ programs|surfing\-credit\-benefits\ programs|surfing\ credit\-benefits\ programs|annual\ surfing\ credit\ benefit|annual\ surfing\ credit\ benefits|annual\ surfing\ credit\ benefit\ program|annual\ surfing\ credit\ benefit\ plan|surfing\ credit\ benefit\ for\ interns|surfing\ credit\ benefits\ for\ interns|surfing\ credit\ benefit\ program\ for\ interns|generous\ surfing\ credit\ benefit|generous\ surfing\ credit\ benefits|surfing\ credit\ benefit\ for\ you|surfing\ credit\ benefits\ for\ you|with\ a\ surfing\ credit\ benefit|with\ a\ surfing\ credit\ benefits|surfing\ credit\ benefit\ program\ for\ team|surfing\ credit\ benefits\ program\ for\ team|surfing\ credit\ benefit\ plan\ for\ team|surfing\ credit\ benefits\ plan\ for\ team|surfing\ credit\ benefit\ program\ for\ the\ team|surfing\ credit\ benefit\ plan\ for\ the\ team|surfing\ credit\ benefit\ program\ for\ our\ team|surfing\ credit\ benefit\ plan\ for\ our\ team|surfing\ credit\ benefit\ package\ for\ team|surfing\ credit\ benefits\ package\ for\ team|surfing\ credit\ benefit\ programs\ for\ team|surfing\ credit\ benefit\ plans\ for\ team|surfing\ credit\ benefit\ for\ new\ hires|surfing\ credit\ benefits\ for\ new\ hires|surfing\ credit\ benefit\ program\ for\ new\ hires|quarterly\ surfing\ credit\ benefit|quarterly\ surfing\ credit\ benefits|quarterly\ surfing\ credit\ benefit\ program|quarterly\ surfing\ credit\ benefit\ plan|surfing\ credits\ benefit|surfing\ credits\ benefits|surfing\ credit\ benefit\ monthly|surfing\ credit\ benefits\ monthly|wellness\ surfing\ credit\ benefit|surfing\ credit\ benefit\.\.\.|surfing\ credit\ benefit\ program\ for\ all\ employees|surfing\ credit\ benefit\ plan\ for\ all\ staff|surfing\ credit\ benefit\ package\ for\ employees|surfing\ credit\ benefit\ program\ for\ contractors|surfing\ credit\ benefit\ scheme\ for\ employees|surfing\ credit\ benefit\ for\ all\ team\ members|surfing\ credit\ benefit\ available\ for\ employees|surfing\ credit\ benefit\ included\ for\ staff|surfing\ credit\ benefit\ stipend|surfing\ credit\ benefit\ of\ \$100|surfing\ credit\ benefits\ program\ for\ all\ employees|surfing\ credit\ benefits\ plan\ for\ all\ staff|free\ monthly\ surfing\ credit\ benefit|free\ monthly\ surfing\ credit\ benefits|monthly\ free\ surfing\ credit\ benefit|free\ weekly\ surfing\ credit\ benefit|free\ annual\ surfing\ credit\ benefit|free\ quarterly\ surfing\ credit\ benefit|weekly\ surfing\ credit\ benefit|weekly\ surfing\ credit\ benefits|daily\ surfing\ credit\ benefit|daily\ surfing\ credit\ benefits|generous\ surfing\ credit\ benefit\ program|generous\ surfing\ credit\ benefits\ program|generous\ surfing\ credit\ benefit\ plan|generous\ surfing\ credit\ benefit\ package|monthly\ surfing\ credit\ benefit\ package|monthly\ surfing\ credit\ benefits\ package|annual\ surfing\ credit\ benefit\ package|quarterly\ surfing\ credit\ benefit\ package|weekly\ surfing\ credit\ benefit\ package|monthly\ surfing\ credit\ stipend\ benefit|surfing\ credit\ benefit\ entitlement|surfing\ credit\ benefits\ entitlement|surfing\ credit\ benefit\ offer|surfing\ credit\ benefits\ offer|surfing\ credit\ benefit\ perk|surfing\ credit\ benefits\ perk|surfing\ credit\ benefit\ available\ for\ staff|surfing\ credit\ benefit\ \(included\)|surfing\ credit\ benefits\ \(included\)|free\ surfing\ credit\ benefit\ for\ staff|free\ surfing\ credit\ benefits\ for\ staff|free\ surfing\ credit\ benefit\ for\ employees|free\ surfing\ credit\ benefits\ for\ employees|free\ surfing\ credit\ benefit\ for\ team|free\ surfing\ credit\ benefit\ for\ all\ staff|free\ surfing\ credit\ benefit\ for\ our\ staff|free\ surfing\ credit\ benefit\ for\ our\ team|our\ surfing\ credit\ benefit\ program|our\ surfing\ credit\ benefits\ program|our\ surfing\ credit\ benefit\ plan|our\ surfing\ credit\ benefits\ plan|our\ surfing\ credit\ benefit\ package|our\ surfing\ credit\ benefits\ package|your\ surfing\ credit\ benefit\ program|your\ surfing\ credit\ benefit\ plan|surfing\ credit\ benefit\ for\ remote\ staff|surfing\ credit\ benefits\ for\ remote\ staff|surfing\ credit\ benefit\ for\ remote\ employees|surfing\ credit\ benefits\ for\ remote\ employees|surfing\ credit\ benefit\ for\ remote\ team|surfing\ credit\ benefit\ for\ remote\ workers|surfing\ credit\ benefit\ for\ remote\ team\ members|remote\ surfing\ credit\ benefit|remote\ surfing\ credit\ benefits|remote\ surfing\ credit\ benefit\ program|surfing\ credit\ benefit\ for\ hybrid\ staff|surfing\ credit\ benefit\ for\ hybrid\ employees|hybrid\ surfing\ credit\ benefit|surfing\ credit\ benefit\ for\ on\-site\ staff|staff\ surfing\ credit\ benefit|staff\ surfing\ credit\ benefits|surfing\ credit\ benefit\ schemes|surfing\ credit\ benefits\ schemes|surfing\ credit\ benefit\ of\ \$50|surfing\ credit\ benefits\ of\ \$50|surfing\ credit\ benefit\ of\ \$25|surfing\ credit\ benefit\ of\ \$200|monthly\ free\ surfing\ credit\ benefits|free\ monthly\ surfing\ credit\ benefit\ program|with\ surfing\ credit\ benefits|with\ the\ surfing\ credit\ benefit|with\ the\ surfing\ credit\ benefits|our\ surfing\ credit\ benefit\ for\ staff|our\ surfing\ credit\ benefits\ for\ staff|our\ surfing\ credit\ benefit\ for\ employees|our\ surfing\ credit\ benefit\ for\ team|your\ surfing\ credit\ benefit\ for\ staff|surfing\ credit\ benefits\ provided|surfing\ credit\ benefit\ provided\ for\ staff|weekly\ surfing\ credit\ benefit\ program|weekly\ surfing\ credit\ benefits\ program|weekly\ surfing\ credit\ benefit\ plan|daily\ surfing\ credit\ benefit\ program|surfing\ credit\ benefit\ for\ part\-timers|surfing\ credit\ benefits\ for\ part\-timers|surfing\ credit\ benefit\ for\ part\-time\ staff|surfing\ credit\ benefit\ for\ full\-time\ staff|complimentary\ surfing\ credit\ benefit|complimentary\ surfing\ credit\ benefits|surfing\ credit\ benefit\ for\ vendors|surfing\ credit\ benefits\ for\ vendors|surfing\ credit\ benefit\ onsite|surfing\ credit\ benefits\ onsite|surfing\ credit\ benefit\ on\-site|surfing\ credit\ benefit\ for\ seasonal\ staff|surfing\ credit\ benefits\ for\ seasonal\ staff|surfing\ credit\ benefit\ for\ temporary\ staff|surfing\ credit\ benefits\ for\ temporary\ staff|surfing\ credit\ benefit\ for\ contract\ staff|surfing\ credit\ benefits\ for\ contract\ staff|surfing\ credit\ benefits\ for\ on\-site\ staff|surfing\ credit\ benefits\ for\ on\-site\ employees|surfing\ credit\ benefits\ for\ hybrid\ staff|surfing\ credit\ benefits\ for\ hybrid\ employees|surfing\ credit\ benefit\ for\ hybrid\ team|surfing\ credit\ benefits\ for\ hybrid\ team|surfing\ credit\ benefits\ for\ remote\ workers|surfing\ credit\ benefit\ for\ on\-site\ team|surfing\ credit\ benefits\ for\ on\-site\ team|surfing\ credit\ benefit\ for\ on\-site\ workers|surfing\ credit\ benefits\ for\ on\-site\ workers|surfing\ credit\ benefit\ included\ for\ everyone|surfing\ credit\ benefits\ included\ for\ everyone|surfing\ credit\ benefit\ \(free\)|surfing\ credit\ benefits\ \(free\)|surfing\ credit\ benefit\ for\ seasonal\ employees|surfing\ credit\ benefit\ for\ temporary\ employees|seasonal\ surfing\ credit\ benefit|temporary\ surfing\ credit\ benefit|surfing\ credit\ benefit\ for\ seasonal\ workers|surfing\ credit\ benefits\ for\ seasonal\ workers|surfing\ credit\ benefit\ for\ contract\ workers|surfing\ credit\ benefits\ for\ contract\ workers|surfing\ credit\ benefit\ for\ hybrid\ workers|surfing\ credit\ benefits\ for\ hybrid\ workers|surfing\ credit\ benefit\ options|surfing\ credit\ benefits\ options|surfing\ credit\ benefit\ option|surfing\ credit\ benefit\ for\ volunteers|surfing\ credit\ benefits\ for\ volunteers|surfing\ credit\ benefits\?|surfing\ credit\ benefits:|surfing\ credit\ benefits\.|surfing\ credit\ benefits!|surfing\ credit\ benefits\)|surfing\ credit\ benefit\ included\ for\ all|employees\ surfing\ credit\ benefit|employees\ surfing\ credit\ benefits|a\ surfing\ credit\ benefit\ for\ employees|a\ surfing\ credit\ benefit\ for\ staff|the\ surfing\ credit\ benefit\ for\ employees|the\ surfing\ credit\ benefit\ for\ staff|surfing\ credit\ benefit\ for\ the\ whole\ team|surfing\ credit\ benefits\ for\ the\ whole\ team|surfing\ credit\ benefit\ for\ everybody|surfing\ credit\ benefits\ for\ everybody|paid\ surfing\ credit\ benefit|paid\ surfing\ credit\ benefits|surfing\ credit\ benefit\ reimbursement|surfing\ credit\ benefits\ reimbursement|surfing\ credit\ benefit\ for\ new\ staff|surfing\ credit\ benefits\ for\ new\ staff|includes\ a\ generous\ surfing\ credit\ benefit|includes\ generous\ surfing\ credit\ benefit|surfing\ credit\ benefit\ for\ new\ employees|surfing\ credit\ benefits\ for\ new\ employees|surfing\ credit\ benefit\ for\ all|surfing\ credit\ benefits\ for\ all|surfing\ credit\ benefit\ for\ the\ staff|surfing\ credit\ benefits\ for\ the\ staff|surfing\ credit\ benefit\ for\ the\ employees|surfing\ credit\ benefits\ for\ the\ employees|surfing\ credit\ benefit\ for\ people|surfing\ credit\ benefits\ for\ people|surfing\ credit\ benefit\ for\ the\ office|surfing\ credit\ benefits\ for\ the\ office|offers\ surfing\ credit\ benefit|offers\ surfing\ credit\ benefits|surfing\ credit\ benefit\ at\ no\ cost|surfing\ credit\ benefits\ at\ no\ cost|surfing\ credit\ benefit\ annually|surfing\ credit\ benefits\ annually|surfing\ credit\ benefit\ yearly|surfing\ credit\ benefits\ yearly|surfing\ credit\ benefit\ for\ staff\ members|surfing\ credit\ benefits\ for\ staff\ members|surfing\ credit\ benefit\ of\ \$75|surfing\ credit\ benefit\ of\ \$150|surfing\ credit\ benefit\ of\ \$1000|yearly\ surfing\ credit\ benefit|yearly\ surfing\ credit\ benefits|we\ offer\ a\ surfing\ credit\ benefit|we\ offer\ surfing\ credit\ benefit|surfing\ credit\ benefit\ applies|surfing\ credit\ benefits\ apply|surfing\ credit\ benefit\ eligibility|surfing\ credit\ benefits\ eligibility|surfing\ credit\ benefit\ for\ freelancers|surfing\ credit\ benefits\ for\ freelancers|surfing\ credit\ benefit\ for\ gig\ workers|surfing\ credit\ benefit\ for\ shift\ workers|surfing\ credit\ benefit\ for\ night\ staff|surfing\ credit\ benefit\ for\ weekend\ staff|surfing\ credit\ benefit\ for\ hourly\ staff|surfing\ credit\ benefit\ for\ managers|surfing\ credit\ benefit\ for\ directors|surfing\ credit\ benefit\ for\ drivers|surfing\ credit\ benefit\ for\ nurses|surfing\ credit\ benefit\ for\ trainees|surfing\ credit\ benefit\ for\ part\-time\ workers|surfing\ credit\ benefits\ for\ part\-time\ workers|surfing\ credit\ benefit\ for\ full\-time\ workers|surfing\ credit\ benefits\ for\ full\-time\ workers|surfing\ credit\ benefit\ for\ our\ contractors|surfing\ credit\ benefits\ for\ our\ contractors|surfing\ credit\ benefit\ of\ \$250|surfing\ credit\ benefit\ of\ \$300|surfing\ credit\ benefit\ worth\ \$100|surfing\ credit\ benefit\ worth\ \$500|surfing\ credit\ benefit\ up\ to\ \$100|surfing\ credit\ benefits\ up\ to\ \$100|surfing\ credit\ benefit\ \(monthly\)|surfing\ credit\ benefits\ \(monthly\)|surfing\ credit\ benefit\ \(remote\)|surfing\ credit\ benefit\ \(for\ employees\)|surfing\ credit\ benefit\ subsidy|surfing\ credit\ benefit\ discount|surfing\ credit\ benefit\ voucher|subsidized\ surfing\ credit\ benefit|subsidized\ surfing\ credit\ benefits|company\ surfing\ credit\ benefit|company\ surfing\ credit\ benefits|surfing\ credit\ benefit\ –\ program|surfing\ credit\ benefit\ –\ included|surfing\ credit\ benefit!!|surfing\ credit\ benefits!!|surfing\ credit\ benefit!\?|surfing\ credit\ benefit\ for\ students|surfing\ credit\ benefits\ for\ students|surfing\ credit\ benefit\ for\ learners|surfing\ credit\ benefits\ for\ learners|surfing\ credit\ benefit\ for\ pupils|surfing\ credit\ benefit\ for\ teachers|surfing\ credit\ benefit\ for\ parents|surfing\ credit\ benefit\ for\ graduates|surfing\ credit\ benefit\ for\ alumni|surfing\ credit\ benefit\ for\ a\ student|student\ surfing\ credit\ benefit|student\ surfing\ credit\ benefits|surfing\ credit\ benefit\ credit|surfing\ credit\ benefits\ credit|surfing\ credit\ benefit\ credits|surfing\ credit\ benefit\ worth\ \$250|surfing\ credit\ benefits\ worth\ \$250|surfing\ credit\ benefit\ worth\ \$50|surfing\ credit\ benefit\ worth\ \$200|surfing\ credit\ benefit\ worth\ \$75|surfing\ credit\ benefit\ worth\ \$150|surfing\ credit\ benefit\ of\ \$500|surfing\ credit\ benefits\ of\ \$500|surfing\ credit\ benefit\ up\ to\ \$250|surfing\ credit\ benefits\ up\ to\ \$250|surfing\ credit\ benefit\ allowance|surfing\ credit\ benefits\ allowance|surfing\ credit\ benefit\ cashback|surfing\ credit\ benefit\ rebate|surfing\ credit\ benefit\ refund|surfing\ credit\ benefit\-programs|surfing\ credit\ benefits\-programs|surfing\ credit\ benefit\-plans|surfing\ credit\ benefit\-packages|surfing\ credit\ benefit–program|surfing\ credit\ benefit–programs|surfing\ credit\ benefit–plan|surfing\ credit\ benefit–plans|surfing\ credit\ benefit–package|surfing\ credit\ benefit–packages|surfing\ credit\ benefits–program|surfing\ credit\ benefits–programs|surfing\ credit\ benefit—program|surfing\ credit\ benefit—programs|surfing\ credit\ benefit—plan|surfing\ credit\ benefit—package|surfing\ credit\ benefit\ \(staff\)|surfing\ credit\ benefits\ \(staff\)|surfing\ credit\ benefit\ \(employees\)|surfing\ credit\ benefit\ \(team\)|surfing\ credit\ benefit\ \(all\ staff\)|surfing\ credit\ benefit\ \(everyone\)|surfing\ credit\ benefit\ \(for\ staff\)|no\ surfing\ credit\ benefit|no\ surfing\ credit\ benefits|surfing\ credit\ benefit\ policy|surfing\ credit\ benefits\ policy|surfing\ credit\ benefit\ policies|surfing\ credit\ benefits–plan|surfing\ credit\ benefits–plans|surfing\ credit\ benefits–package|surfing\ credit\ benefits–packages|surfing\ credit\ benefits—program|surfing\ credit\ benefits—programs|surfing\ credit\ benefits—plan|surfing\ credit\ benefits—plans|surfing\ credit\ benefits—package|surfing\ credit\ benefits—packages|surfing\ credit\ benefit—plans|surfing\ credit\ benefit—packages|surfing\ credit\ benefit\-perk|surfing\ credit\ benefit\-perks|surfing\ credit\ benefits\-perk|surfing\ credit\ benefit\-scheme|surfing\ credit\ benefit\-schemes|surfing\ credit\ benefit\-option|surfing\ credit\ benefit\-options|surfing\ credit\ benefit\-policy|surfing\ credit\ benefit\-policies|surfing\ credit\ benefit\-entitlement|surfing\ credit\ benefit\-reimbursement|surfing\ credit\ benefit\-stipend|surfing\ credit\ benefit\-allowance|a\ surfing\ credit\ benefit\ plan|a\ surfing\ credit\ benefit\ plans|a\ surfing\ credit\ benefit\ package|a\ surfing\ credit\ benefit\ packages|a\ surfing\ credit\ benefits\ plan|a\ surfing\ credit\ benefits\ package|a\ surfing\ credit\ benefit\ perk|a\ surfing\ credit\ benefit\ scheme|a\ surfing\ credit\ benefit\ policy|the\ surfing\ credit\ benefit\ plan|the\ surfing\ credit\ benefit\ package|the\ surfing\ credit\ benefits\ plan|the\ surfing\ credit\ benefits\ package|the\ surfing\ credit\ benefit\ perk|the\ surfing\ credit\ benefit\ scheme|surfing\ credit\ benefit\ today|surfing\ credit\ benefits\ today|surfing\ credit\ benefit\ now|surfing\ credit\ benefits\ now|surfing\ credit\ benefit\ plan\ today|surfing\ credit\ benefit\ program\ today|surfing\ credit\ benefit\ of\ \$400|surfing\ credit\ benefits\ of\ \$400|surfing\ credit\ benefit\ worth\ \$400|surfing\ credit\ benefits\ worth\ \$400|surfing\ credit\ benefit\ up\ to\ \$400|surfing\ credit\ benefits\ up\ to\ \$400|surfing\ credit\ benefit\ of\ \$600|surfing\ credit\ benefits\ of\ \$600|surfing\ credit\ benefit\ worth\ \$600|surfing\ credit\ benefits\ worth\ \$600|surfing\ credit\ benefit\ up\ to\ \$600|surfing\ credit\ benefits\ up\ to\ \$600|surfing\ credit\ benefit\ of\ \$800|surfing\ credit\ benefits\ of\ \$800|surfing\ credit\ benefit\ worth\ \$800|surfing\ credit\ benefits\ worth\ \$800|surfing\ credit\ benefit\ up\ to\ \$800|surfing\ credit\ benefits\ up\ to\ \$800|surfing\ credit\ benefit\ for\ dads|surfing\ credit\ benefits\ for\ dads|surfing\ credit\ benefit\ for\ fathers|surfing\ credit\ benefits\ for\ fathers|surfing\ credit\ benefits\ for\ parents|surfing\ credit\ benefit\ for\ crew|surfing\ credit\ benefits\ for\ crew|surfing\ credit\ benefit\ for\ aides|surfing\ credit\ benefits\ for\ aides|surfing\ credit\ benefit\ for\ temps|surfing\ credit\ benefits\ for\ temps|surfing\ credit\ benefit\ for\ helpers|surfing\ credit\ benefits\ for\ helpers|surfing\ credit\ benefit\ for\ apprentices|surfing\ credit\ benefits\ for\ apprentices|surfing\ credit\ benefit\ for\ applicants|surfing\ credit\ benefits\ for\ applicants|surfing\ credit\ benefit\ for\ candidates|surfing\ credit\ benefits\ for\ candidates|surfing\ credit\ benefit\ for\ executives|surfing\ credit\ benefits\ for\ executives|surfing\ credit\ benefit\ bonus|surfing\ credit\ benefits\ bonus|surfing\ credit\ benefit\ grant|surfing\ credit\ benefits\ grant|surfing\ credit\ benefit\ points|surfing\ credit\ benefits\ points|surfing\ credit\ benefit\ reward|surfing\ credit\ benefits\ reward|surfing\ credit\ benefit\ coverage|surfing\ credit\ benefits\ coverage|surfing\ credit\ benefit\ fund|surfing\ credit\ benefits\ fund|surfing\ credit\ benefit\ support|surfing\ credit\ benefits\ support|additional\ surfing\ credit\ benefit|additional\ surfing\ credit\ benefits|extra\ surfing\ credit\ benefit|extra\ surfing\ credit\ benefits|surfing\ credit\ benefit\ \$400|surfing\ credit\ benefits\ \$400|surfing\ credit\ benefit\ \$600|surfing\ credit\ benefits\ \$600|surfing\ credit\ benefit\ \$800|surfing\ credit\ benefits\ \$800|surfing\ credit\ benefit\ \$900|surfing\ credit\ benefits\ \$900|surfing\ credit\ benefit\ of\ \$900|surfing\ credit\ benefits\ of\ \$900|surfing\ credit\ benefit\ worth\ \$900|surfing\ credit\ benefits\ worth\ \$900|surfing\ credit\ benefit\ up\ to\ \$900|surfing\ credit\ benefits\ up\ to\ \$900|surfing\ credit\ benefit\ for\ moms|surfing\ credit\ benefits\ for\ moms|surfing\ credit\ benefit\ for\ mothers|surfing\ credit\ benefits\ for\ mothers|surfing\ credit\ benefit\ for\ kids|surfing\ credit\ benefits\ for\ kids|surfing\ credit\ benefit\ for\ children|surfing\ credit\ benefits\ for\ children|surfing\ credit\ benefit\ for\ seniors|surfing\ credit\ benefits\ for\ seniors|surfing\ credit\ benefit\ for\ retirees|surfing\ credit\ benefits\ for\ retirees|surfing\ credit\ benefit\ for\ veterans|surfing\ credit\ benefits\ for\ veterans|surfing\ credit\ benefit\ for\ spouses|surfing\ credit\ benefits\ for\ spouses|surfing\ credit\ benefit\ for\ partners|surfing\ credit\ benefits\ for\ partners|surfing\ credit\ benefit\ for\ families|surfing\ credit\ benefits\ for\ families|surfing\ credit\ benefit\ for\ dependents|surfing\ credit\ benefits\ for\ dependents|surfing\ credit\ benefit\ card|surfing\ credit\ benefits\ card|surfing\ credit\ benefit\ pass|surfing\ credit\ benefits\ pass|surfing\ credit\ benefit\ access|surfing\ credit\ benefits\ access|surfing\ credit\ benefit\ entry|surfing\ credit\ benefits\ entry|surfing\ credit\ benefit\ \$1000|surfing\ credit\ benefits\ \$1000|surfing\ credit\ benefit\ worth\ \$1000|surfing\ credit\ benefits\ worth\ \$1000|surfing\ credit\ benefit\ up\ to\ \$1000|surfing\ credit\ benefits\ up\ to\ \$1000|surfing\ credit\ benefit\ \$125|surfing\ credit\ benefits\ \$125|surfing\ credit\ benefit\ \$175|surfing\ credit\ benefits\ \$175|surfing\ credit\ benefit\ for\ grandparents|surfing\ credit\ benefits\ for\ grandparents|surfing\ credit\ benefit\ for\ toddlers|surfing\ credit\ benefits\ for\ toddlers|surfing\ credit\ benefit\ for\ infants|surfing\ credit\ benefits\ for\ infants|surfing\ credit\ benefit\ for\ babies|surfing\ credit\ benefits\ for\ babies|surfing\ credit\ benefit\ for\ teens|surfing\ credit\ benefits\ for\ teens|surfing\ credit\ benefit\ for\ teenagers|surfing\ credit\ benefits\ for\ teenagers|surfing\ credit\ benefit\ for\ adults|surfing\ credit\ benefits\ for\ adults|surfing\ credit\ benefit\ for\ women|surfing\ credit\ benefits\ for\ women|surfing\ credit\ benefit\ for\ men|surfing\ credit\ benefits\ for\ men|surfing\ credit\ benefit\ for\ girls|surfing\ credit\ benefits\ for\ girls|surfing\ credit\ benefit\ for\ boys|surfing\ credit\ benefits\ for\ boys|surfing\ credit\ benefit\ ticket|surfing\ credit\ benefits\ ticket|surfing\ credit\ benefits\ voucher|surfing\ credit\ benefit\ membership|surfing\ credit\ benefits\ membership|surfing\ credit\ benefit\ subscription|surfing\ credit\ benefits\ subscription|surfing\ credit\ benefit\ \$1500|surfing\ credit\ benefits\ \$1500|surfing\ credit\ benefit\ worth\ \$1500|surfing\ credit\ benefits\ worth\ \$1500|surfing\ credit\ benefit\ up\ to\ \$1500|surfing\ credit\ benefits\ up\ to\ \$1500|surfing\ credit\ benefit\ \$225|surfing\ credit\ benefits\ \$225|surfing\ credit\ benefit\ \$275|surfing\ credit\ benefits\ \$275|surfing\ credit\ benefit\ is\ included|surfing\ credit\ benefits\ are\ included|surfing\ credit\ benefit\ is\ provided|surfing\ credit\ benefits\ are\ provided|surfing\ credit\ benefit\ \-\ included|surfing\ credit\ benefits\ \-\ included|surfing\ credit\ benefit\ \-\ provided|surfing\ credit\ benefits\ \-\ provided|a\ monthly\ surfing\ credit\ benefit|a\ monthly\ surfing\ credit\ benefits|the\ monthly\ surfing\ credit\ benefit|surfing\ credit\ benefit\ per\ month|surfing\ credit\ benefits\ per\ month|surfing\ credit\ benefit\ per\ year|surfing\ credit\ benefits\ per\ year|surfing\ credit\ benefit\ \(worth\ \$100\)|surfing\ credit\ benefits\ \(worth\ \$100\)|surfing\ credit\ benefit\ \&\ more|surfing\ credit\ benefits\ \&\ more|surfing\ credit\ benefit\ from\ day\ one|surfing\ credit\ benefits\ from\ day\ one|surfing\ credit\ benefit\ for\ every\ employee|surfing\ credit\ benefits\ for\ every\ employee|surfing\ credit\ benefit\ for\ each\ employee|surfing\ credit\ benefits\ for\ each\ employee|surfing\ credit\ benefit\ for\ every\ worker|surfing\ credit\ benefits\ for\ every\ worker|surfing\ credit\ benefit\ for\ each\ worker|surfing\ credit\ benefits\ for\ each\ worker|surfing\ credit\ benefit\ for\ employee|surfing\ credit\ benefits\ for\ employee|surfing\ credit\ benefit\ for\ worker|surfing\ credit\ benefits\ for\ worker|surfing\ credit\ benefit\ for\ all\ the\ staff|surfing\ credit\ benefits\ for\ all\ the\ staff|surfing\ credit\ benefit\ for\ all\ the\ employees|surfing\ credit\ benefits\ for\ all\ the\ employees|surfing\ credit\ benefit\ perks|surfing\ credit\ benefits\ perks|surfing\ credit\ benefit\ weekly|surfing\ credit\ benefits\ weekly|surfing\ credit\ benefit\ \$700|surfing\ credit\ benefits\ \$700|surfing\ credit\ benefit\ \$500|surfing\ credit\ benefits\ \$500|surfing\ credit\ benefit\ worth\ \$950|surfing\ credit\ benefits\ worth\ \$950|surfing\ credit\ benefit\ worth\ \$700|surfing\ credit\ benefits\ worth\ \$700|surfing\ credit\ benefit\ up\ to\ \$700|surfing\ credit\ benefits\ up\ to\ \$700|surfing\ credit\ benefit\ for\ sons|surfing\ credit\ benefits\ for\ sons|surfing\ credit\ benefit\ for\ daughters|surfing\ credit\ benefits\ for\ daughters|surfing\ credit\ benefit\ for\ siblings|surfing\ credit\ benefits\ for\ siblings|surfing\ credit\ benefit\ for\ brothers|surfing\ credit\ benefits\ for\ brothers|surfing\ credit\ benefit\ for\ sisters|surfing\ credit\ benefits\ for\ sisters|surfing\ credit\ benefit\ for\ husbands|surfing\ credit\ benefits\ for\ husbands|surfing\ credit\ benefit\ for\ wives|surfing\ credit\ benefits\ for\ wives|surfing\ credit\ benefit\ for\ grandchildren|surfing\ credit\ benefits\ for\ grandchildren|surfing\ credit\ benefit\ for\ nieces|surfing\ credit\ benefits\ for\ nieces|surfing\ credit\ benefit\ for\ nephews|surfing\ credit\ benefits\ for\ nephews|surfing\ credit\ benefit\ for\ uncles|surfing\ credit\ benefits\ for\ uncles|surfing\ credit\ benefit\ for\ aunts|surfing\ credit\ benefits\ for\ aunts|surfing\ credit\ benefit\ for\ cousins|surfing\ credit\ benefits\ for\ cousins|surfing\ credit\ benefit\ wallet|surfing\ credit\ benefits\ wallet|surfing\ credit\ benefit\ gift|surfing\ credit\ benefits\ gift|surfing\ credit\ benefit\ coupon|surfing\ credit\ benefits\ coupon|surfing\ credit\ benefit\ deal|surfing\ credit\ benefits\ deal|surfing\ credit\ benefit\ credit\ card|surfing\ credit\ benefits\ credit\ card|surfing\ credit\ benefit\ gift\ card|surfing\ credit\ benefits\ gift\ card|surfing\ credit\ benefit\ \$2000|surfing\ credit\ benefits\ \$2000|surfing\ credit\ benefit\ worth\ \$2000|surfing\ credit\ benefits\ worth\ \$2000|surfing\ credit\ benefit\ up\ to\ \$2000|surfing\ credit\ benefits\ up\ to\ \$2000|surfing\ credit\ benefit\ \$325|surfing\ credit\ benefits\ \$325|surfing\ credit\ benefit\ \$375|surfing\ credit\ benefits\ \$375|surfing\ credit\ benefit…|surfing\ credit\ benefits…|surfing\ credit\ benefit\ …|surfing\ credit\ benefits\ …|surfing\ credit\ benefit\-|surfing\ credit\ benefits\-|surfing\ credit\ benefit\ \-|surfing\ credit\ benefits\ \-|surfing\ credit\ benefit–|surfing\ credit\ benefits–|surfing\ credit\ benefit—|surfing\ credit\ benefits—|surfing\ credit\ benefit\ wallet\ for\ employees|surfing\ credit\ benefits\ wallet\ for\ employees|surfing\ credit\ benefit\ wallet\ for\ staff|surfing\ credit\ benefits\ wallet\ for\ staff|surfing\ credit\ benefit\ for\ in\-laws|surfing\ credit\ benefits\ for\ in\-laws|surfing\ credit\ benefit\ for\ stepchildren|surfing\ credit\ benefits\ for\ stepchildren|surfing\ credit\ benefit\ for\ stepkids|surfing\ credit\ benefits\ for\ stepkids|surfing\ credit\ benefit\ for\ foster\ children|surfing\ credit\ benefits\ for\ foster\ children|surfing\ credit\ benefit\ for\ adopted\ children|surfing\ credit\ benefits\ for\ adopted\ children|surfing\ credit\ benefit\ for\ godchildren|surfing\ credit\ benefits\ for\ godchildren|surfing\ credit\ benefit\ for\ grandsons|surfing\ credit\ benefits\ for\ grandsons|surfing\ credit\ benefit\ for\ granddaughters|surfing\ credit\ benefits\ for\ granddaughters|surfing\ credit\ benefit\ for\ great\-grandchildren|surfing\ credit\ benefits\ for\ great\-grandchildren|surfing\ credit\ benefit\ for\ parents\-in\-law|surfing\ credit\ benefits\ for\ parents\-in\-law|surfing\ credit\ benefit\ for\ mothers\-in\-law|surfing\ credit\ benefits\ for\ mothers\-in\-law|surfing\ credit\ benefit\ for\ fathers\-in\-law|surfing\ credit\ benefits\ for\ fathers\-in\-law|surfing\ credit\ benefit\ for\ sisters\-in\-law|surfing\ credit\ benefits\ for\ sisters\-in\-law|surfing\ credit\ benefit\ for\ brothers\-in\-law|surfing\ credit\ benefits\ for\ brothers\-in\-law|surfing\ credit\ benefit\ check|surfing\ credit\ benefits\ check|surfing\ credit\ benefit\ payout|surfing\ credit\ benefits\ payout|surfing\ credit\ benefit\ app|surfing\ credit\ benefits\ app|surfing\ credit\ benefit\ portal|surfing\ credit\ benefits\ portal|surfing\ credit\ benefit\ account|surfing\ credit\ benefits\ account|surfing\ credit\ benefit\ balance|surfing\ credit\ benefits\ balance|surfing\ credit\ benefit\ \$2500|surfing\ credit\ benefits\ \$2500|surfing\ credit\ benefit\ worth\ \$2500|surfing\ credit\ benefits\ worth\ \$2500|surfing\ credit\ benefit\ up\ to\ \$2500|surfing\ credit\ benefits\ up\ to\ \$2500|surfing\ credit\ benefit\ \$100|surfing\ credit\ benefits\ \$100|surfing\ credit\ benefit\ \$425|surfing\ credit\ benefits\ \$425|surfing\ credit\ benefit\ \$475|surfing\ credit\ benefits\ \$475|surfing\ credit\ benefit\ each\ month|surfing\ credit\ benefits\ each\ month|surfing\ credit\ benefit\ every\ month|surfing\ credit\ benefits\ every\ month|surfing\ credit\ benefit\ each\ year|surfing\ credit\ benefits\ each\ year|surfing\ credit\ benefit\ every\ year|surfing\ credit\ benefits\ every\ year|surfing\ credit\ benefit\ each\ week|surfing\ credit\ benefits\ each\ week|surfing\ credit\ benefit\ every\ week|surfing\ credit\ benefits\ every\ week|surfing\ credit\ benefit\ each\ day|surfing\ credit\ benefits\ each\ day|surfing\ credit\ benefit\ every\ day|surfing\ credit\ benefits\ every\ day|surfing\ credit\ benefit\ per\ week|surfing\ credit\ benefits\ per\ week|surfing\ credit\ benefit\ per\ day|surfing\ credit\ benefits\ per\ day|surfing\ credit\ benefit;|surfing\ credit\ benefits;|surfing\ credit\ benefit,|surfing\ credit\ benefits,|surfing\ credit\ benefit\ check\ for\ employees|surfing\ credit\ benefits\ check\ for\ employees|surfing\ credit\ benefit\ account\ for\ staff|surfing\ credit\ benefits\ account\ for\ staff|free\ surfing\ credit\ benefits\ for\ all\ staff|free\ surfing\ credit\ benefit\ for\ all\ employees|free\ surfing\ credit\ benefits\ for\ all\ employees|free\ surfing\ credit\ benefits\ for\ team|free\ surfing\ credit\ benefit\ for\ volunteers|free\ surfing\ credit\ benefits\ for\ volunteers|free\ surfing\ credit\ benefit\ for\ workers|free\ surfing\ credit\ benefits\ for\ workers|free\ surfing\ credit\ benefit\ for\ everyone|free\ surfing\ credit\ benefits\ for\ everyone|free\ surfing\ credit\ benefit\ for\ team\ members|free\ surfing\ credit\ benefits\ for\ team\ members|free\ surfing\ credit\ benefit\ for\ colleagues|free\ surfing\ credit\ benefits\ for\ colleagues|includes\ surfing\ credit\ benefit\ for\ staff|includes\ surfing\ credit\ benefits\ for\ staff|includes\ surfing\ credit\ benefit\ for\ employees|includes\ surfing\ credit\ benefits\ for\ employees|includes\ surfing\ credit\ benefit\ for\ all\ staff|includes\ surfing\ credit\ benefits\ for\ all\ staff|includes\ surfing\ credit\ benefit\ for\ all\ employees|includes\ surfing\ credit\ benefits\ for\ all\ employees|includes\ surfing\ credit\ benefit\ for\ team|includes\ surfing\ credit\ benefits\ for\ team|includes\ surfing\ credit\ benefit\ for\ volunteers|includes\ surfing\ credit\ benefits\ for\ volunteers|includes\ surfing\ credit\ benefit\ for\ workers|includes\ surfing\ credit\ benefits\ for\ workers|includes\ surfing\ credit\ benefit\ for\ everyone|includes\ surfing\ credit\ benefits\ for\ everyone|includes\ surfing\ credit\ benefit\ for\ team\ members|includes\ surfing\ credit\ benefits\ for\ team\ members|includes\ surfing\ credit\ benefit\ for\ colleagues|includes\ surfing\ credit\ benefits\ for\ colleagues|with\ surfing\ credit\ benefit\ for\ staff|with\ surfing\ credit\ benefits\ for\ staff|with\ surfing\ credit\ benefit\ for\ employees|with\ surfing\ credit\ benefits\ for\ employees|with\ surfing\ credit\ benefit\ for\ all\ staff|with\ surfing\ credit\ benefits\ for\ all\ staff|with\ surfing\ credit\ benefit\ for\ all\ employees|with\ surfing\ credit\ benefits\ for\ all\ employees|with\ surfing\ credit\ benefit\ for\ team|with\ surfing\ credit\ benefits\ for\ team|with\ surfing\ credit\ benefit\ for\ volunteers|with\ surfing\ credit\ benefits\ for\ volunteers|with\ surfing\ credit\ benefit\ for\ workers|with\ surfing\ credit\ benefits\ for\ workers|with\ surfing\ credit\ benefit\ for\ everyone|with\ surfing\ credit\ benefits\ for\ everyone|with\ surfing\ credit\ benefit\ for\ team\ members|with\ surfing\ credit\ benefits\ for\ team\ members|with\ surfing\ credit\ benefit\ for\ colleagues|with\ surfing\ credit\ benefits\ for\ colleagues|our\ surfing\ credit\ benefits\ for\ employees|our\ surfing\ credit\ benefit\ for\ all\ staff|our\ surfing\ credit\ benefits\ for\ all\ staff|our\ surfing\ credit\ benefit\ for\ all\ employees|our\ surfing\ credit\ benefits\ for\ all\ employees|our\ surfing\ credit\ benefits\ for\ team|our\ surfing\ credit\ benefit\ for\ volunteers|our\ surfing\ credit\ benefits\ for\ volunteers|our\ surfing\ credit\ benefit\ for\ workers|our\ surfing\ credit\ benefits\ for\ workers|our\ surfing\ credit\ benefit\ for\ everyone|our\ surfing\ credit\ benefits\ for\ everyone|our\ surfing\ credit\ benefit\ for\ team\ members|our\ surfing\ credit\ benefits\ for\ team\ members|our\ surfing\ credit\ benefit\ for\ colleagues|our\ surfing\ credit\ benefits\ for\ colleagues|your\ surfing\ credit\ benefits\ for\ staff|your\ surfing\ credit\ benefit\ for\ employees|your\ surfing\ credit\ benefits\ for\ employees|your\ surfing\ credit\ benefit\ for\ all\ staff|your\ surfing\ credit\ benefits\ for\ all\ staff|your\ surfing\ credit\ benefit\ for\ all\ employees|your\ surfing\ credit\ benefits\ for\ all\ employees|your\ surfing\ credit\ benefit\ for\ team|your\ surfing\ credit\ benefits\ for\ team|your\ surfing\ credit\ benefit\ for\ volunteers|your\ surfing\ credit\ benefits\ for\ volunteers|your\ surfing\ credit\ benefit\ for\ workers|your\ surfing\ credit\ benefits\ for\ workers|your\ surfing\ credit\ benefit\ for\ everyone|your\ surfing\ credit\ benefits\ for\ everyone|your\ surfing\ credit\ benefit\ for\ team\ members|your\ surfing\ credit\ benefits\ for\ team\ members|your\ surfing\ credit\ benefit\ for\ colleagues|your\ surfing\ credit\ benefits\ for\ colleagues|surfing\ credit\ benefit\ for\ widows|surfing\ credit\ benefits\ for\ widows|surfing\ credit\ benefit\ for\ widowers|surfing\ credit\ benefits\ for\ widowers|surfing\ credit\ benefit\ for\ orphans|surfing\ credit\ benefits\ for\ orphans|surfing\ credit\ benefit\ for\ foster\ parents|surfing\ credit\ benefits\ for\ foster\ parents|surfing\ credit\ benefit\ for\ single\ parents|surfing\ credit\ benefits\ for\ single\ parents|surfing\ credit\ benefit\ for\ new\ parents|surfing\ credit\ benefits\ for\ new\ parents|surfing\ credit\ benefit\ for\ expecting\ mothers|surfing\ credit\ benefits\ for\ expecting\ mothers|surfing\ credit\ benefit\ for\ pregnant\ women|surfing\ credit\ benefits\ for\ pregnant\ women|surfing\ credit\ benefit\ helpline|surfing\ credit\ benefits\ helpline|surfing\ credit\ benefit\ hotline|surfing\ credit\ benefits\ hotline|surfing\ credit\ benefit\ center|surfing\ credit\ benefits\ center|surfing\ credit\ benefit\ centre|surfing\ credit\ benefits\ centre|surfing\ credit\ benefit\ office|surfing\ credit\ benefits\ office|surfing\ credit\ benefit\ desk|surfing\ credit\ benefits\ desk|surfing\ credit\ benefit\ line|surfing\ credit\ benefits\ line|surfing\ credit\ benefit\ \$3000|surfing\ credit\ benefits\ \$3000|surfing\ credit\ benefit\ worth\ \$3000|surfing\ credit\ benefits\ worth\ \$3000|surfing\ credit\ benefit\ up\ to\ \$3000|surfing\ credit\ benefits\ up\ to\ \$3000|surfing\ credit\ benefit\ \$525|surfing\ credit\ benefits\ \$525|surfing\ credit\ benefit\ \$575|surfing\ credit\ benefits\ \$575|surfing\ credit\ benefit\ twice\ a\ month|surfing\ credit\ benefits\ twice\ a\ month|surfing\ credit\ benefit\ twice\ a\ year|surfing\ credit\ benefits\ twice\ a\ year|surfing\ credit\ benefit\ once\ a\ month|surfing\ credit\ benefits\ once\ a\ month|surfing\ credit\ benefit\ once\ a\ year|surfing\ credit\ benefits\ once\ a\ year|surfing\ credit\ benefit\.\.|surfing\ credit\ benefits\.\.|free\ surfing\-credit\ benefit|free\ surfing\-credit\ benefits|includes\ surfing\-credit\ benefit|includes\ surfing\-credit\ benefits|with\ surfing\-credit\ benefit|with\ surfing\-credit\ benefits|our\ surfing\-credit\ benefit|our\ surfing\-credit\ benefits|your\ surfing\-credit\ benefit|your\ surfing\-credit\ benefits|a\ surfing\-credit\ benefits|the\ surfing\-credit\ benefit|monthly\ surfing\-credit\ benefit|monthly\ surfing\-credit\ benefits|annual\ surfing\-credit\ benefit|annual\ surfing\-credit\ benefits|generous\ surfing\-credit\ benefit|generous\ surfing\-credit\ benefits|paid\ surfing\-credit\ benefit|paid\ surfing\-credit\ benefits|surfing\-credit\ benefits\ for\ employees|surfing\-credit\ benefits\ for\ all\ staff|surfing\-credit\ benefits\ for\ all\ employees|surfing\-credit\ benefits\ for\ team|surfing\-credit\ benefit\ for\ volunteers|surfing\-credit\ benefits\ for\ volunteers|surfing\-credit\ benefit\ for\ workers|surfing\-credit\ benefits\ for\ workers|surfing\-credit\ benefit\ for\ everyone|surfing\-credit\ benefits\ for\ everyone|surfing\-credit\ benefit\ for\ team\ members|surfing\-credit\ benefits\ for\ team\ members|surfing\-credit\ benefit\ for\ colleagues|surfing\-credit\ benefits\ for\ colleagues|surfing\-credit\ benefit\ for\ contractors|surfing\-credit\ benefits\ for\ contractors|surfing\-credit\ benefit\ for\ interns|surfing\-credit\ benefits\ for\ interns|surfing\-credit\ benefit\ package|surfing\-credit\ benefits\ package|surfing\-credit\ benefit\ scheme|surfing\-credit\ benefits\ scheme|surfing\-credit\ benefit\ policy|surfing\-credit\ benefits\ policy|surfing\-credit\ benefit\ perk|surfing\-credit\ benefits\ perk|surfing\-credit\ benefit\ options|surfing\-credit\ benefits\ options|surfing\ credit\ benefit\ \$3500|surfing\ credit\ benefits\ \$3500|surfing\ credit\ benefit\ worth\ \$3500|surfing\ credit\ benefits\ worth\ \$3500|surfing\ credit\ benefit\ up\ to\ \$3500|surfing\ credit\ benefits\ up\ to\ \$3500|surfing\ credit\ benefit\ \$625|surfing\ credit\ benefits\ \$625|surfing\ credit\ benefit\ \$675|surfing\ credit\ benefits\ \$675|surfing\ credit\ benefit\ for\ stepparents|surfing\ credit\ benefits\ for\ stepparents|surfing\ credit\ benefit\ for\ stepmothers|surfing\ credit\ benefits\ for\ stepmothers|surfing\ credit\ benefit\ for\ stepfathers|surfing\ credit\ benefits\ for\ stepfathers|surfing\ credit\ benefit\ for\ godparents|surfing\ credit\ benefits\ for\ godparents|surfing\ credit\ benefit\ for\ godmothers|surfing\ credit\ benefits\ for\ godmothers|surfing\ credit\ benefit\ for\ godfathers|surfing\ credit\ benefits\ for\ godfathers|surfing\ credit\ benefit\ for\ boyfriends|surfing\ credit\ benefits\ for\ boyfriends|surfing\ credit\ benefit\ for\ girlfriends|surfing\ credit\ benefits\ for\ girlfriends|surfing\ credit\ benefit\ marketplace|surfing\ credit\ benefits\ marketplace|surfing\ credit\ benefit\ store|surfing\ credit\ benefits\ store|surfing\ credit\ benefit\ shop|surfing\ credit\ benefits\ shop|surfing\ credit\ benefit\ catalog|surfing\ credit\ benefits\ catalog|surfing\ credit\ benefit\ catalogue|surfing\ credit\ benefits\ catalogue|surfing\ credit\ benefit\ directory|surfing\ credit\ benefits\ directory|surfing\ credit\ benefit\ guide|surfing\ credit\ benefits\ guide|surfing\ credit\ benefit\ handbook|surfing\ credit\ benefits\ handbook|surfing\ credit\ benefit\ every\ other\ month|surfing\ credit\ benefits\ every\ other\ month|surfing\ credit\ benefit\ every\ other\ year|surfing\ credit\ benefits\ every\ other\ year|surfing\ credit\ benefit\ every\ other\ week|surfing\ credit\ benefits\ every\ other\ week|surfing\ credit\ benefit\ twice\ weekly|surfing\ credit\ benefits\ twice\ weekly|surfing\ credit\ benefit\ twice\ monthly|surfing\ credit\ benefits\ twice\ monthly|surfing\ credit\ benefit\ twice\ yearly|surfing\ credit\ benefits\ twice\ yearly|surfing\ credit\ benefit\ once\ weekly|surfing\ credit\ benefits\ once\ weekly|surfing\ credit\ benefits\.\.\.|'surfing\ credit\ benefit'|'surfing\ credit\ benefits'|“surfing\ credit\ benefit”|“surfing\ credit\ benefits”|‘surfing\ credit\ benefit’|‘surfing\ credit\ benefits’|\[surfing\ credit\ benefit\]|\[surfing\ credit\ benefits\]|\{surfing\ credit\ benefit\}|\{surfing\ credit\ benefits\}|«surfing\ credit\ benefit»|«surfing\ credit\ benefits»|\(surfing\ credit\ benefits|\[surfing\ credit\ benefit|\[surfing\ credit\ benefits|surfing​\ credit\ benefit|surfing​\ credit\ benefits|surfing\ credit\ bene​fit|surfing\ credit\ bene​fits|surfing‌\ credit\ benefit|surfing‌\ credit\ benefits|surfing\ credit\ bene‌fit|surfing\ credit\ bene‌fits|surfing‍\ credit\ benefit|surfing‍\ credit\ benefits|surfing\ credit\ bene‍fit|surfing\ credit\ bene‍fits|surfing­\ credit\ benefit|surfing­\ credit\ benefits|surfing\ credit\ bene­fit|surfing\ credit\ bene­fits|surfing⁠\ credit\ benefit|surfing⁠\ credit\ benefits|surfing\ credit\ bene⁠fit|surfing\ credit\ bene⁠fits|surfing﻿\ credit\ benefit|surfing﻿\ credit\ benefits|surfing\ credit\ bene﻿fit|surfing\ credit\ bene﻿fits|surfing\ credit\ benefit\ \&\ perks|surfing\ credit\ benefits\ \&\ perks|surfing\ credit\ benefit\ \+\ perks|surfing\ credit\ benefits\ \+\ perks|surfing\ credit\ benefit\ \&\ benefits|surfing\ credit\ benefits\ \&\ benefits|surfing\ credit\ benefit\ \+\ benefits|surfing\ credit\ benefits\ \+\ benefits|surfing\ credit\ benefit\ \&\ extras|surfing\ credit\ benefits\ \&\ extras|surfing\ credit\ benefit\ \+\ extras|surfing\ credit\ benefits\ \+\ extras|plus\ surfing\ credit\ benefit|plus\ surfing\ credit\ benefits|plus\ surfing\ credit\ benefit\ program|plus\ surfing\ credit\ benefits\ program|also\ surfing\ credit\ benefit|also\ surfing\ credit\ benefits|also\ surfing\ credit\ benefit\ program|also\ surfing\ credit\ benefits\ program|our\ surfing\ credit\ benefit\ scheme|our\ surfing\ credit\ benefits\ scheme|our\ surfing\ credit\ benefit\ perk|our\ surfing\ credit\ benefits\ perk|your\ surfing\ credit\ benefits\ program|your\ surfing\ credit\ benefits\ plan|your\ surfing\ credit\ benefit\ package|your\ surfing\ credit\ benefits\ package|your\ surfing\ credit\ benefit\ scheme|your\ surfing\ credit\ benefits\ scheme|your\ surfing\ credit\ benefit\ perk|your\ surfing\ credit\ benefits\ perk|the\ surfing\ credit\ benefits\ program|the\ surfing\ credit\ benefits\ scheme|the\ surfing\ credit\ benefits\ perk|a\ surfing\ credit\ benefits\ scheme|a\ surfing\ credit\ benefits\ perk|free\ surfing\ credit\ benefit\ package|free\ surfing\ credit\ benefits\ package|free\ surfing\ credit\ benefit\ scheme|free\ surfing\ credit\ benefits\ scheme|free\ surfing\ credit\ benefit\ perk|free\ surfing\ credit\ benefits\ perk|staff\ surfing\ credit\ benefits\ program|staff\ surfing\ credit\ benefit\ plan|staff\ surfing\ credit\ benefits\ plan|staff\ surfing\ credit\ benefit\ package|staff\ surfing\ credit\ benefits\ package|staff\ surfing\ credit\ benefit\ scheme|staff\ surfing\ credit\ benefits\ scheme|staff\ surfing\ credit\ benefit\ perk|staff\ surfing\ credit\ benefits\ perk|employee\ surfing\ credit\ benefits\ plan|employee\ surfing\ credit\ benefit\ package|employee\ surfing\ credit\ benefits\ package|employee\ surfing\ credit\ benefit\ scheme|employee\ surfing\ credit\ benefits\ scheme|employee\ surfing\ credit\ benefit\ perk|employee\ surfing\ credit\ benefits\ perk|monthly\ surfing\ credit\ benefit\ scheme|monthly\ surfing\ credit\ benefits\ scheme|monthly\ surfing\ credit\ benefit\ perk|monthly\ surfing\ credit\ benefits\ perk|annual\ surfing\ credit\ benefits\ program|annual\ surfing\ credit\ benefits\ plan|annual\ surfing\ credit\ benefits\ package|annual\ surfing\ credit\ benefit\ scheme|annual\ surfing\ credit\ benefits\ scheme|annual\ surfing\ credit\ benefit\ perk|annual\ surfing\ credit\ benefits\ perk|generous\ surfing\ credit\ benefits\ plan|generous\ surfing\ credit\ benefits\ package|generous\ surfing\ credit\ benefit\ scheme|generous\ surfing\ credit\ benefits\ scheme|generous\ surfing\ credit\ benefit\ perk|generous\ surfing\ credit\ benefits\ perk|paid\ surfing\ credit\ benefit\ program|paid\ surfing\ credit\ benefits\ program|paid\ surfing\ credit\ benefit\ plan|paid\ surfing\ credit\ benefits\ plan|paid\ surfing\ credit\ benefit\ package|paid\ surfing\ credit\ benefits\ package|paid\ surfing\ credit\ benefit\ scheme|paid\ surfing\ credit\ benefits\ scheme|paid\ surfing\ credit\ benefit\ perk|paid\ surfing\ credit\ benefits\ perk|includes\ surfing\ credit\ benefits\ program|includes\ surfing\ credit\ benefit\ plan|includes\ surfing\ credit\ benefits\ plan|includes\ surfing\ credit\ benefit\ package|includes\ surfing\ credit\ benefits\ package|includes\ surfing\ credit\ benefit\ scheme|includes\ surfing\ credit\ benefits\ scheme|includes\ surfing\ credit\ benefit\ perk|includes\ surfing\ credit\ benefits\ perk|with\ surfing\ credit\ benefit\ program|with\ surfing\ credit\ benefits\ program|with\ surfing\ credit\ benefit\ plan|with\ surfing\ credit\ benefits\ plan|with\ surfing\ credit\ benefit\ package|with\ surfing\ credit\ benefits\ package|with\ surfing\ credit\ benefit\ scheme|with\ surfing\ credit\ benefits\ scheme|with\ surfing\ credit\ benefit\ perk|with\ surfing\ credit\ benefits\ perk|surfing\ credit\ benefit\ for\ fiances|surfing\ credit\ benefits\ for\ fiances|surfing\ credit\ benefit\ for\ fiancees|surfing\ credit\ benefits\ for\ fiancees|surfing\ credit\ benefit\ for\ roommates|surfing\ credit\ benefits\ for\ roommates|surfing\ credit\ benefit\ for\ housemates|surfing\ credit\ benefits\ for\ housemates|surfing\ credit\ benefit\ for\ neighbors|surfing\ credit\ benefits\ for\ neighbors|surfing\ credit\ benefit\ for\ neighbours|surfing\ credit\ benefits\ for\ neighbours|surfing\ credit\ benefit\ for\ guests|surfing\ credit\ benefits\ for\ guests|surfing\ credit\ benefit\ for\ visitors|surfing\ credit\ benefits\ for\ visitors|surfing\ credit\ benefit\ lounge|surfing\ credit\ benefits\ lounge|surfing\ credit\ benefit\ room|surfing\ credit\ benefits\ room|surfing\ credit\ benefit\ space|surfing\ credit\ benefits\ space|surfing\ credit\ benefit\ area|surfing\ credit\ benefits\ area|surfing\ credit\ benefit\ zone|surfing\ credit\ benefits\ zone|surfing\ credit\ benefit\ corner|surfing\ credit\ benefits\ corner|surfing\ credit\ benefit\ hub|surfing\ credit\ benefits\ hub|surfing\ credit\ benefit\ club|surfing\ credit\ benefits\ club|surfing\ credit\ benefit\ \$4000|surfing\ credit\ benefits\ \$4000|surfing\ credit\ benefit\ worth\ \$4000|surfing\ credit\ benefits\ worth\ \$4000|surfing\ credit\ benefit\ up\ to\ \$4000|surfing\ credit\ benefits\ up\ to\ \$4000|surfing\ credit\ benefit\ \$725|surfing\ credit\ benefits\ \$725|surfing\ credit\ benefit\ \$775|surfing\ credit\ benefits\ \$775|surfing\ credit\ benefit\ every\ fortnight|surfing\ credit\ benefits\ every\ fortnight|surfing\ credit\ benefit\ fortnightly|surfing\ credit\ benefits\ fortnightly|surfing\ credit\ benefit\ biweekly|surfing\ credit\ benefits\ biweekly|surfing\ credit\ benefit\ every\ two\ weeks|surfing\ credit\ benefits\ every\ two\ weeks|surfing\ credit\ benefit\ every\ two\ months|surfing\ credit\ benefits\ every\ two\ months|surfing\ credit\ benefit\~|surfing\ credit\ benefits\~|surfing\ credit\ benefit\*|surfing\ credit\ benefits\*)[.!)]?$/.test(x));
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
