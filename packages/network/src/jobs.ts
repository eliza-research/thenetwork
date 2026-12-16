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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/\s+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:skateboarding\ ticket\ benefit|skateboarding\ ticket\ benefit\ program|skateboarding\ ticket\ provided\ benefit|skateboarding\ ticket\ allowance\ benefit|skateboarding\ ticket\ stipend\ benefit|skateboarding\ ticket\ coverage\ benefit|skateboarding\ ticket\ benefit\ provided|employee\ skateboarding\ ticket\ benefit|skateboarding\ ticket\ benefits|skateboarding\ ticket\ benefit\ included|skateboarding\ ticket\ benefit\ package|includes\ skateboarding\ ticket\ benefit|free\ skateboarding\ ticket\ benefit|skateboarding\ ticket\ benefit\-program|skateboarding\-ticket\ benefit\-program|skateboarding\ ticket\ benefit\ plan|skateboarding\ ticket\ benefit\ offered|skateboarding\ ticket\ benefits\ program|skateboarding\ ticket\-benefit|skateboarding\-ticket\ benefit|skateboarding\-ticket\-benefit|skateboarding\ ticket\-benefit\ program|skateboarding\ ticket\ benefits\ package|employee\ skateboarding\ ticket\ benefits|skateboarding\ ticket\ benefits\ included|skateboarding\-ticket\ benefits|skateboarding\ ticket\ benefits\ plan|skateboarding\ ticket\ benefits\ offered|includes\ skateboarding\ ticket\ benefits|free\ skateboarding\ ticket\ benefits|a\ skateboarding\ ticket\ benefit|the\ skateboarding\ ticket\ benefit|\(skateboarding\ ticket\ benefit\)|skateboarding\ ticket\ benefit\?|skateboarding\ ticket\ benefit:|skateboarding–ticket\ benefit|a\ skateboarding\ ticket\ benefits|the\ skateboarding\ ticket\ benefits|skateboarding\ ticket\ benefit\ available|skateboarding\ ticket\ benefits\ available|our\ skateboarding\ ticket\ benefit|with\ skateboarding\ ticket\ benefit|skateboarding\ ticket–benefit|skateboarding\ ticket\ benefit\ for\ staff|skateboarding\ ticket\ benefits\ for\ staff|skateboarding—ticket\ benefit|skateboarding\ ticket—benefit|skateboarding—ticket\ benefits|skateboarding\ ticket—benefits|skateboarding–ticket\ benefits|skateboarding\ ticket–benefits|skateboarding\ ticket\-benefits|skateboarding\-ticket\-benefits|skateboarding\ ticket\-benefits\ program|skateboarding\-ticket\ benefits\ program|skateboarding\ ticket\ benefit\ for\ all\ employees|skateboarding\ ticket\ benefits\ for\ all\ employees|skateboarding\-ticket\ benefit\ program|skateboarding\-ticket\ benefit\ plan|skateboarding\-ticket\ benefits\ plan|skateboarding\ ticket\ benefit\ programs|skateboarding\ ticket\ benefits\ programs|skateboarding\ ticket\ benefits\-program|skateboarding–ticket\ benefit\ program|skateboarding—ticket\ benefit\ program|a\ skateboarding\ ticket\ benefit\ program|the\ skateboarding\ ticket\ benefit\ program|a\ skateboarding\ ticket\ benefits\ program|skateboarding–ticket–benefit|skateboarding–ticket–benefits|skateboarding—ticket—benefit|skateboarding\ ticket\ benefit\ for\ team|skateboarding\ ticket\ benefits\ for\ team|including\ skateboarding\ ticket\ benefit|including\ skateboarding\ ticket\ benefits|includes\ a\ skateboarding\ ticket\ benefit|including\ a\ skateboarding\ ticket\ benefit|your\ skateboarding\ ticket\ benefit|skateboarding\ ticket\ benefit\ packages|skateboarding\ ticket\ benefit\ plans|skateboarding\ ticket\ benefits\ packages|skateboarding\ ticket\ benefits\ plans|skateboarding\ ticket\ benefit\ for\ members|skateboarding\ ticket\ benefit\ for\ workers|skateboarding—ticket—benefits|skateboarding\ ticket\ benefit\ program\ for\ employees|skateboarding\ ticket\ benefits\ program\ for\ employees|skateboarding\ ticket\ benefit\ plan\ for\ staff|skateboarding\ ticket\ benefits\ plan\ for\ staff|skateboarding\ ticket\ benefit\ program\ for\ staff|skateboarding\ ticket\ benefit\ plan\ for\ employees|skateboarding\ ticket\ benefits\ program\ for\ staff|skateboarding\ ticket\ benefits\ plan\ for\ employees|skateboarding\ ticket\ benefit\ for\ our\ staff|skateboarding\ ticket\ benefits\ for\ our\ staff|skateboarding\ ticket\ benefit\ for\ our\ team|skateboarding\ ticket\ benefits\ for\ our\ team|skateboarding\ ticket\ benefit\ for\ our\ employees|employee\ skateboarding\ ticket\ benefit\ program|employee\ skateboarding\ ticket\ benefits\ program|employee\ skateboarding\ ticket\ benefit\ plan|employees\ skateboarding\ ticket\ benefit\ program|staff\ skateboarding\ ticket\ benefit\ program|monthly\ skateboarding\ ticket\ benefit|monthly\ skateboarding\ ticket\ benefits|monthly\ skateboarding\ ticket\ benefit\ program|monthly\ skateboarding\ ticket\ benefits\ program|monthly\ skateboarding\ ticket\ benefit\ plan|monthly\ skateboarding\ ticket\ benefits\ plan|free\ skateboarding\ ticket\ benefit\ plan|free\ skateboarding\ ticket\ benefits\ plan|free\ skateboarding\ ticket\ benefit\ program|free\ skateboarding\ ticket\ benefits\ program|skateboarding\ ticket\ benefit\ plan\ provided|skateboarding\ ticket\ benefits\ plan\ provided|skateboarding\ ticket\ benefit\ program\ provided|skateboarding\ ticket\ benefit\ package\ provided|our\ skateboarding\ ticket\ benefits|skateboarding\-ticket\ benefit\ for\ staff|skateboarding\-ticket\ benefits\ for\ staff|skateboarding\-ticket\ benefit\ for\ employees|skateboarding\-ticket\ benefit\ for\ team|skateboarding\-ticket\ benefit\ for\ all\ employees|skateboarding\-ticket\ benefit\ for\ all\ staff|skateboarding\ ticket\ benefit\ for\ contractors|skateboarding\ ticket\ benefits\ for\ contractors|skateboarding\ ticket\ benefit\ scheme|skateboarding\ ticket\ benefits\ scheme|a\ skateboarding\-ticket\-benefit|a\ skateboarding\-ticket\ benefit|a\ skateboarding\ ticket\-benefit|the\ skateboarding\-ticket\-benefit|the\ skateboarding\-ticket\ benefits|the\ skateboarding\ ticket\-benefits|the\ skateboarding\-ticket\-benefits|skateboarding\-ticket\ benefits\ programs|skateboarding\-ticket\-benefits\ programs|skateboarding\ ticket\-benefits\ programs|annual\ skateboarding\ ticket\ benefit|annual\ skateboarding\ ticket\ benefits|annual\ skateboarding\ ticket\ benefit\ program|annual\ skateboarding\ ticket\ benefit\ plan|skateboarding\ ticket\ benefit\ for\ interns|skateboarding\ ticket\ benefits\ for\ interns|skateboarding\ ticket\ benefit\ program\ for\ interns|generous\ skateboarding\ ticket\ benefit|generous\ skateboarding\ ticket\ benefits|skateboarding\ ticket\ benefit\ for\ you|skateboarding\ ticket\ benefits\ for\ you|with\ a\ skateboarding\ ticket\ benefit|with\ a\ skateboarding\ ticket\ benefits|skateboarding\ ticket\ benefit\ program\ for\ team|skateboarding\ ticket\ benefits\ program\ for\ team|skateboarding\ ticket\ benefit\ plan\ for\ team|skateboarding\ ticket\ benefits\ plan\ for\ team|skateboarding\ ticket\ benefit\ program\ for\ the\ team|skateboarding\ ticket\ benefit\ plan\ for\ the\ team|skateboarding\ ticket\ benefit\ program\ for\ our\ team|skateboarding\ ticket\ benefit\ plan\ for\ our\ team|skateboarding\ ticket\ benefit\ package\ for\ team|skateboarding\ ticket\ benefits\ package\ for\ team|skateboarding\ ticket\ benefit\ programs\ for\ team|skateboarding\ ticket\ benefit\ plans\ for\ team|skateboarding\ ticket\ benefit\ for\ new\ hires|skateboarding\ ticket\ benefits\ for\ new\ hires|skateboarding\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ skateboarding\ ticket\ benefit|quarterly\ skateboarding\ ticket\ benefits|quarterly\ skateboarding\ ticket\ benefit\ program|quarterly\ skateboarding\ ticket\ benefit\ plan|skateboarding\ tickets\ benefit|skateboarding\ tickets\ benefits|skateboarding\ ticket\ benefit\ monthly|skateboarding\ ticket\ benefits\ monthly|wellness\ skateboarding\ ticket\ benefit|skateboarding\ ticket\ benefit\.\.\.|skateboarding\ ticket\ benefit\ program\ for\ all\ employees|skateboarding\ ticket\ benefit\ plan\ for\ all\ staff|skateboarding\ ticket\ benefit\ package\ for\ employees|skateboarding\ ticket\ benefit\ program\ for\ contractors|skateboarding\ ticket\ benefit\ scheme\ for\ employees|skateboarding\ ticket\ benefit\ for\ all\ team\ members|skateboarding\ ticket\ benefit\ available\ for\ employees|skateboarding\ ticket\ benefit\ included\ for\ staff|skateboarding\ ticket\ benefit\ stipend|skateboarding\ ticket\ benefit\ of\ \$100|skateboarding\ ticket\ benefits\ program\ for\ all\ employees|skateboarding\ ticket\ benefits\ plan\ for\ all\ staff|free\ weekly\ skateboarding\ ticket\ benefit|free\ annual\ skateboarding\ ticket\ benefit|weekly\ skateboarding\ ticket\ benefit|weekly\ skateboarding\ ticket\ benefits|daily\ skateboarding\ ticket\ benefit|daily\ skateboarding\ ticket\ benefits|generous\ skateboarding\ ticket\ benefit\ program|generous\ skateboarding\ ticket\ benefits\ program|generous\ skateboarding\ ticket\ benefit\ plan|generous\ skateboarding\ ticket\ benefit\ package|monthly\ skateboarding\ ticket\ benefit\ package|monthly\ skateboarding\ ticket\ benefits\ package|annual\ skateboarding\ ticket\ benefit\ package|quarterly\ skateboarding\ ticket\ benefit\ package|weekly\ skateboarding\ ticket\ benefit\ package|monthly\ skateboarding\ ticket\ stipend\ benefit|skateboarding\ ticket\ benefit\ entitlement|skateboarding\ ticket\ benefits\ entitlement|skateboarding\ ticket\ benefit\ offer|skateboarding\ ticket\ benefits\ offer|skateboarding\ ticket\ benefit\ perk|skateboarding\ ticket\ benefits\ perk|skateboarding\ ticket\ benefit\ available\ for\ staff|skateboarding\ ticket\ benefit\ \(included\)|skateboarding\ ticket\ benefits\ \(included\)|free\ skateboarding\ ticket\ benefit\ for\ staff|free\ skateboarding\ ticket\ benefits\ for\ staff|free\ skateboarding\ ticket\ benefit\ for\ employees|free\ skateboarding\ ticket\ benefits\ for\ employees|free\ skateboarding\ ticket\ benefit\ for\ team|free\ skateboarding\ ticket\ benefit\ for\ all\ staff|free\ skateboarding\ ticket\ benefit\ for\ our\ staff|free\ skateboarding\ ticket\ benefit\ for\ our\ team|our\ skateboarding\ ticket\ benefit\ program|our\ skateboarding\ ticket\ benefits\ program|our\ skateboarding\ ticket\ benefit\ plan|our\ skateboarding\ ticket\ benefits\ plan|our\ skateboarding\ ticket\ benefit\ package|our\ skateboarding\ ticket\ benefits\ package|your\ skateboarding\ ticket\ benefit\ program|your\ skateboarding\ ticket\ benefit\ plan|skateboarding\ ticket\ benefit\ for\ remote\ staff|skateboarding\ ticket\ benefits\ for\ remote\ staff|skateboarding\ ticket\ benefit\ for\ remote\ employees|skateboarding\ ticket\ benefits\ for\ remote\ employees|skateboarding\ ticket\ benefit\ for\ remote\ team|skateboarding\ ticket\ benefit\ for\ remote\ workers|skateboarding\ ticket\ benefit\ for\ remote\ team\ members|remote\ skateboarding\ ticket\ benefit|remote\ skateboarding\ ticket\ benefits|remote\ skateboarding\ ticket\ benefit\ program|skateboarding\ ticket\ benefit\ for\ hybrid\ staff|skateboarding\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ skateboarding\ ticket\ benefit|skateboarding\ ticket\ benefit\ for\ on\-site\ staff|staff\ skateboarding\ ticket\ benefit|staff\ skateboarding\ ticket\ benefits|skateboarding\ ticket\ benefit\ schemes|skateboarding\ ticket\ benefits\ schemes|skateboarding\ ticket\ benefit\ of\ \$50|skateboarding\ ticket\ benefits\ of\ \$50|skateboarding\ ticket\ benefit\ of\ \$25|skateboarding\ ticket\ benefit\ of\ \$200|monthly\ free\ skateboarding\ ticket\ benefits|free\ monthly\ skateboarding\ ticket\ benefit\ program|with\ skateboarding\ ticket\ benefits|with\ the\ skateboarding\ ticket\ benefit|with\ the\ skateboarding\ ticket\ benefits|our\ skateboarding\ ticket\ benefit\ for\ staff|our\ skateboarding\ ticket\ benefits\ for\ staff|our\ skateboarding\ ticket\ benefit\ for\ employees|our\ skateboarding\ ticket\ benefit\ for\ team|your\ skateboarding\ ticket\ benefit\ for\ staff|skateboarding\ ticket\ benefits\ provided|skateboarding\ ticket\ benefit\ provided\ for\ staff|weekly\ skateboarding\ ticket\ benefit\ program|weekly\ skateboarding\ ticket\ benefits\ program|weekly\ skateboarding\ ticket\ benefit\ plan|daily\ skateboarding\ ticket\ benefit\ program|skateboarding\ ticket\ benefit\ for\ part\-timers|skateboarding\ ticket\ benefits\ for\ part\-timers|skateboarding\ ticket\ benefit\ for\ part\-time\ staff|skateboarding\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ skateboarding\ ticket\ benefit|complimentary\ skateboarding\ ticket\ benefits|skateboarding\ ticket\ benefit\ for\ vendors|skateboarding\ ticket\ benefits\ for\ vendors|skateboarding\ ticket\ benefit\ onsite|skateboarding\ ticket\ benefits\ onsite|skateboarding\ ticket\ benefit\ on\-site|skateboarding\ ticket\ benefit\ for\ seasonal\ staff|skateboarding\ ticket\ benefits\ for\ seasonal\ staff|skateboarding\ ticket\ benefit\ for\ temporary\ staff|skateboarding\ ticket\ benefits\ for\ temporary\ staff|skateboarding\ ticket\ benefit\ for\ contract\ staff|skateboarding\ ticket\ benefits\ for\ contract\ staff|skateboarding\ ticket\ benefits\ for\ on\-site\ staff|skateboarding\ ticket\ benefits\ for\ on\-site\ employees|skateboarding\ ticket\ benefits\ for\ hybrid\ staff|skateboarding\ ticket\ benefits\ for\ hybrid\ employees|skateboarding\ ticket\ benefit\ for\ hybrid\ team|skateboarding\ ticket\ benefits\ for\ hybrid\ team|skateboarding\ ticket\ benefits\ for\ remote\ workers|skateboarding\ ticket\ benefit\ for\ on\-site\ team|skateboarding\ ticket\ benefits\ for\ on\-site\ team|skateboarding\ ticket\ benefit\ for\ on\-site\ workers|skateboarding\ ticket\ benefits\ for\ on\-site\ workers|skateboarding\ ticket\ benefit\ included\ for\ everyone|skateboarding\ ticket\ benefits\ included\ for\ everyone|skateboarding\ ticket\ benefit\ \(free\)|skateboarding\ ticket\ benefits\ \(free\)|skateboarding\ ticket\ benefit\ for\ seasonal\ employees|skateboarding\ ticket\ benefit\ for\ temporary\ employees|seasonal\ skateboarding\ ticket\ benefit|temporary\ skateboarding\ ticket\ benefit|skateboarding\ ticket\ benefit\ for\ seasonal\ workers|skateboarding\ ticket\ benefits\ for\ seasonal\ workers|skateboarding\ ticket\ benefit\ for\ contract\ workers|skateboarding\ ticket\ benefits\ for\ contract\ workers|skateboarding\ ticket\ benefit\ for\ hybrid\ workers|skateboarding\ ticket\ benefits\ for\ hybrid\ workers|skateboarding\ ticket\ benefit\ for\ all\ workers|skateboarding\ ticket\ benefits\ for\ all\ workers|skateboarding\ ticket\ benefit\ options|skateboarding\ ticket\ benefits\ options|skateboarding\ ticket\ benefit\ option|skateboarding\ ticket\ benefit\ for\ volunteers|skateboarding\ ticket\ benefits\ for\ volunteers|skateboarding\ ticket\ benefits\?|skateboarding\ ticket\ benefits:|skateboarding\ ticket\ benefits\.|skateboarding\ ticket\ benefits!|skateboarding\ ticket\ benefits\)|skateboarding\ ticket\ benefit\ included\ for\ all|employees\ skateboarding\ ticket\ benefit|employees\ skateboarding\ ticket\ benefits|a\ skateboarding\ ticket\ benefit\ for\ employees|a\ skateboarding\ ticket\ benefit\ for\ staff|the\ skateboarding\ ticket\ benefit\ for\ employees|the\ skateboarding\ ticket\ benefit\ for\ staff|skateboarding\ ticket\ benefit\ for\ the\ whole\ team|skateboarding\ ticket\ benefits\ for\ the\ whole\ team|skateboarding\ ticket\ benefit\ for\ everybody|skateboarding\ ticket\ benefits\ for\ everybody|paid\ skateboarding\ ticket\ benefit|paid\ skateboarding\ ticket\ benefits|skateboarding\ ticket\ benefit\ reimbursement|skateboarding\ ticket\ benefits\ reimbursement|skateboarding\ ticket\ benefit\ for\ new\ staff|skateboarding\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ skateboarding\ ticket\ benefit|includes\ generous\ skateboarding\ ticket\ benefit|skateboarding\ ticket\ benefit\ for\ new\ employees|skateboarding\ ticket\ benefits\ for\ new\ employees|skateboarding\ ticket\ benefit\ for\ all|skateboarding\ ticket\ benefits\ for\ all|skateboarding\ ticket\ benefit\ for\ the\ staff|skateboarding\ ticket\ benefits\ for\ the\ staff|skateboarding\ ticket\ benefit\ for\ the\ employees|skateboarding\ ticket\ benefits\ for\ the\ employees|skateboarding\ ticket\ benefit\ for\ people|skateboarding\ ticket\ benefits\ for\ people|skateboarding\ ticket\ benefit\ for\ the\ office|skateboarding\ ticket\ benefits\ for\ the\ office|offers\ skateboarding\ ticket\ benefit|offers\ skateboarding\ ticket\ benefits|skateboarding\ ticket\ benefit\ at\ no\ cost|skateboarding\ ticket\ benefits\ at\ no\ cost|skateboarding\ ticket\ benefit\ annually|skateboarding\ ticket\ benefits\ annually|skateboarding\ ticket\ benefit\ yearly|skateboarding\ ticket\ benefits\ yearly|skateboarding\ ticket\ benefit\ for\ staff\ members|skateboarding\ ticket\ benefits\ for\ staff\ members|skateboarding\ ticket\ benefit\ of\ \$75|skateboarding\ ticket\ benefit\ of\ \$150|skateboarding\ ticket\ benefit\ of\ \$1000|yearly\ skateboarding\ ticket\ benefit|yearly\ skateboarding\ ticket\ benefits|we\ offer\ a\ skateboarding\ ticket\ benefit|we\ offer\ skateboarding\ ticket\ benefit|skateboarding\ ticket\ benefit\ applies|skateboarding\ ticket\ benefits\ apply|skateboarding\ ticket\ benefit\ eligibility|skateboarding\ ticket\ benefits\ eligibility|skateboarding\ ticket\ benefit\ for\ freelancers|skateboarding\ ticket\ benefits\ for\ freelancers|skateboarding\ ticket\ benefit\ for\ gig\ workers|skateboarding\ ticket\ benefit\ for\ shift\ workers|skateboarding\ ticket\ benefit\ for\ night\ staff|skateboarding\ ticket\ benefit\ for\ weekend\ staff|skateboarding\ ticket\ benefit\ for\ hourly\ staff|skateboarding\ ticket\ benefit\ for\ managers|skateboarding\ ticket\ benefit\ for\ directors|skateboarding\ ticket\ benefit\ for\ drivers|skateboarding\ ticket\ benefit\ for\ nurses|skateboarding\ ticket\ benefit\ for\ trainees|skateboarding\ ticket\ benefit\ for\ part\-time\ workers|skateboarding\ ticket\ benefits\ for\ part\-time\ workers|skateboarding\ ticket\ benefit\ for\ full\-time\ workers|skateboarding\ ticket\ benefits\ for\ full\-time\ workers|skateboarding\ ticket\ benefit\ for\ our\ contractors|skateboarding\ ticket\ benefits\ for\ our\ contractors|skateboarding\ ticket\ benefit\ of\ \$250|skateboarding\ ticket\ benefit\ of\ \$300|skateboarding\ ticket\ benefit\ worth\ \$100|skateboarding\ ticket\ benefit\ worth\ \$500|skateboarding\ ticket\ benefit\ up\ to\ \$100|skateboarding\ ticket\ benefits\ up\ to\ \$100|skateboarding\ ticket\ benefit\ \(monthly\)|skateboarding\ ticket\ benefits\ \(monthly\)|skateboarding\ ticket\ benefit\ \(remote\)|skateboarding\ ticket\ benefit\ \(for\ employees\)|skateboarding\ ticket\ benefit\ for\ everyone|skateboarding\ ticket\ benefits\ for\ everyone|skateboarding\ ticket\ benefit\ subsidy|skateboarding\ ticket\ benefit\ discount|skateboarding\ ticket\ benefit\ voucher|subsidized\ skateboarding\ ticket\ benefit|subsidized\ skateboarding\ ticket\ benefits|company\ skateboarding\ ticket\ benefit|company\ skateboarding\ ticket\ benefits|skateboarding\ ticket\ benefit\ –\ program|skateboarding\ ticket\ benefit\ –\ included|skateboarding\ ticket\ benefit!!|skateboarding\ ticket\ benefits!!|skateboarding\ ticket\ benefit!\?|skateboarding\ ticket\ benefit\ for\ students|skateboarding\ ticket\ benefits\ for\ students|skateboarding\ ticket\ benefit\ for\ learners|skateboarding\ ticket\ benefits\ for\ learners|skateboarding\ ticket\ benefit\ for\ pupils|skateboarding\ ticket\ benefit\ for\ teachers|skateboarding\ ticket\ benefit\ for\ parents|skateboarding\ ticket\ benefit\ for\ graduates|skateboarding\ ticket\ benefit\ for\ alumni|skateboarding\ ticket\ benefit\ for\ a\ student|student\ skateboarding\ ticket\ benefit|student\ skateboarding\ ticket\ benefits|skateboarding\ ticket\ benefit\ credit|skateboarding\ ticket\ benefits\ credit|skateboarding\ ticket\ benefit\ credits|skateboarding\ ticket\ benefit\ worth\ \$250|skateboarding\ ticket\ benefits\ worth\ \$250|skateboarding\ ticket\ benefit\ worth\ \$50|skateboarding\ ticket\ benefit\ worth\ \$200|skateboarding\ ticket\ benefit\ worth\ \$75|skateboarding\ ticket\ benefit\ worth\ \$150|skateboarding\ ticket\ benefit\ of\ \$500|skateboarding\ ticket\ benefits\ of\ \$500|skateboarding\ ticket\ benefit\ up\ to\ \$250|skateboarding\ ticket\ benefits\ up\ to\ \$250|skateboarding\ ticket\ benefit\ allowance|skateboarding\ ticket\ benefits\ allowance|skateboarding\ ticket\ benefit\ cashback|skateboarding\ ticket\ benefit\ rebate|skateboarding\ ticket\ benefit\ refund|skateboarding\ ticket\ benefit\-programs|skateboarding\ ticket\ benefits\-programs|skateboarding\ ticket\ benefit\-plans|skateboarding\ ticket\ benefit\-packages|skateboarding\ ticket\ benefit–program|skateboarding\ ticket\ benefit–programs|skateboarding\ ticket\ benefit–plan|skateboarding\ ticket\ benefit–plans|skateboarding\ ticket\ benefit–package|skateboarding\ ticket\ benefit–packages|skateboarding\ ticket\ benefits–program|skateboarding\ ticket\ benefits–programs|skateboarding\ ticket\ benefit—program|skateboarding\ ticket\ benefit—programs|skateboarding\ ticket\ benefit—plan|skateboarding\ ticket\ benefit—package|skateboarding\ ticket\ benefit\ \(staff\)|skateboarding\ ticket\ benefits\ \(staff\)|skateboarding\ ticket\ benefit\ \(employees\)|skateboarding\ ticket\ benefit\ \(team\)|skateboarding\ ticket\ benefit\ \(all\ staff\)|skateboarding\ ticket\ benefit\ \(everyone\)|skateboarding\ ticket\ benefit\ \(for\ staff\)|no\ skateboarding\ ticket\ benefit|no\ skateboarding\ ticket\ benefits|skateboarding\ ticket\ benefit\ policy|skateboarding\ ticket\ benefits\ policy|skateboarding\ ticket\ benefit\ policies|skateboarding\ ticket\ benefit\ for\ colleagues|skateboarding\ ticket\ benefits\ for\ colleagues|skateboarding\ ticket\ benefit\ for\ teammates|skateboarding\ ticket\ benefits\ for\ teammates|skateboarding\ ticket\ benefit\ for\ personnel|skateboarding\ ticket\ benefits\ for\ personnel|skateboarding\ ticket\ benefits–plan|skateboarding\ ticket\ benefits–plans|skateboarding\ ticket\ benefits–package|skateboarding\ ticket\ benefits–packages|skateboarding\ ticket\ benefits—program|skateboarding\ ticket\ benefits—programs|skateboarding\ ticket\ benefits—plan|skateboarding\ ticket\ benefits—plans|skateboarding\ ticket\ benefits—package|skateboarding\ ticket\ benefits—packages|skateboarding\ ticket\ benefit—plans|skateboarding\ ticket\ benefit—packages|skateboarding\ ticket\ benefit\-perk|skateboarding\ ticket\ benefit\-perks|skateboarding\ ticket\ benefits\-perk|skateboarding\ ticket\ benefit\-scheme|skateboarding\ ticket\ benefit\-schemes|skateboarding\ ticket\ benefit\-option|skateboarding\ ticket\ benefit\-options|skateboarding\ ticket\ benefit\-policy|skateboarding\ ticket\ benefit\-policies|skateboarding\ ticket\ benefit\-entitlement|skateboarding\ ticket\ benefit\-reimbursement|skateboarding\ ticket\ benefit\-stipend|skateboarding\ ticket\ benefit\-allowance|a\ skateboarding\ ticket\ benefit\ plan|a\ skateboarding\ ticket\ benefit\ plans|a\ skateboarding\ ticket\ benefit\ package|a\ skateboarding\ ticket\ benefit\ packages|a\ skateboarding\ ticket\ benefits\ plan|a\ skateboarding\ ticket\ benefits\ package|a\ skateboarding\ ticket\ benefit\ perk|a\ skateboarding\ ticket\ benefit\ scheme|a\ skateboarding\ ticket\ benefit\ policy|the\ skateboarding\ ticket\ benefit\ plan|the\ skateboarding\ ticket\ benefit\ package|the\ skateboarding\ ticket\ benefits\ plan|the\ skateboarding\ ticket\ benefits\ package|the\ skateboarding\ ticket\ benefit\ perk|the\ skateboarding\ ticket\ benefit\ scheme|skateboarding\ ticket\ benefit\ today|skateboarding\ ticket\ benefits\ today|skateboarding\ ticket\ benefit\ now|skateboarding\ ticket\ benefits\ now|skateboarding\ ticket\ benefit\ plan\ today|skateboarding\ ticket\ benefit\ program\ today|skateboarding\ ticket\ benefit\ of\ \$400|skateboarding\ ticket\ benefits\ of\ \$400|skateboarding\ ticket\ benefit\ worth\ \$400|skateboarding\ ticket\ benefits\ worth\ \$400|skateboarding\ ticket\ benefit\ up\ to\ \$400|skateboarding\ ticket\ benefits\ up\ to\ \$400|skateboarding\ ticket\ benefit\ of\ \$600|skateboarding\ ticket\ benefits\ of\ \$600|skateboarding\ ticket\ benefit\ worth\ \$600|skateboarding\ ticket\ benefits\ worth\ \$600|skateboarding\ ticket\ benefit\ up\ to\ \$600|skateboarding\ ticket\ benefits\ up\ to\ \$600|skateboarding\ ticket\ benefit\ of\ \$800|skateboarding\ ticket\ benefits\ of\ \$800|skateboarding\ ticket\ benefit\ worth\ \$800|skateboarding\ ticket\ benefits\ worth\ \$800|skateboarding\ ticket\ benefit\ up\ to\ \$800|skateboarding\ ticket\ benefits\ up\ to\ \$800|skateboarding\ ticket\ benefit\ for\ dads|skateboarding\ ticket\ benefits\ for\ dads|skateboarding\ ticket\ benefit\ for\ fathers|skateboarding\ ticket\ benefits\ for\ fathers|skateboarding\ ticket\ benefits\ for\ parents|skateboarding\ ticket\ benefit\ for\ crew|skateboarding\ ticket\ benefits\ for\ crew|skateboarding\ ticket\ benefit\ for\ aides|skateboarding\ ticket\ benefits\ for\ aides|skateboarding\ ticket\ benefit\ for\ temps|skateboarding\ ticket\ benefits\ for\ temps|skateboarding\ ticket\ benefit\ for\ helpers|skateboarding\ ticket\ benefits\ for\ helpers|skateboarding\ ticket\ benefit\ for\ apprentices|skateboarding\ ticket\ benefits\ for\ apprentices|skateboarding\ ticket\ benefit\ for\ applicants|skateboarding\ ticket\ benefits\ for\ applicants|skateboarding\ ticket\ benefit\ for\ candidates|skateboarding\ ticket\ benefits\ for\ candidates|skateboarding\ ticket\ benefit\ for\ executives|skateboarding\ ticket\ benefits\ for\ executives|skateboarding\ ticket\ benefit\ bonus|skateboarding\ ticket\ benefits\ bonus|skateboarding\ ticket\ benefit\ grant|skateboarding\ ticket\ benefits\ grant|skateboarding\ ticket\ benefit\ points|skateboarding\ ticket\ benefits\ points|skateboarding\ ticket\ benefit\ reward|skateboarding\ ticket\ benefits\ reward|skateboarding\ ticket\ benefit\ coverage|skateboarding\ ticket\ benefits\ coverage|skateboarding\ ticket\ benefit\ fund|skateboarding\ ticket\ benefits\ fund|skateboarding\ ticket\ benefit\ support|skateboarding\ ticket\ benefits\ support|additional\ skateboarding\ ticket\ benefit|additional\ skateboarding\ ticket\ benefits|extra\ skateboarding\ ticket\ benefit|extra\ skateboarding\ ticket\ benefits|skateboarding\ ticket\ benefit\ \$400|skateboarding\ ticket\ benefits\ \$400|skateboarding\ ticket\ benefit\ \$600|skateboarding\ ticket\ benefits\ \$600|skateboarding\ ticket\ benefit\ \$800|skateboarding\ ticket\ benefits\ \$800|skateboarding\ ticket\ benefit\ \$900|skateboarding\ ticket\ benefits\ \$900|skateboarding\ ticket\ benefit\ of\ \$900|skateboarding\ ticket\ benefits\ of\ \$900|skateboarding\ ticket\ benefit\ worth\ \$900|skateboarding\ ticket\ benefits\ worth\ \$900|skateboarding\ ticket\ benefit\ up\ to\ \$900|skateboarding\ ticket\ benefits\ up\ to\ \$900|skateboarding\ ticket\ benefit\ for\ moms|skateboarding\ ticket\ benefits\ for\ moms|skateboarding\ ticket\ benefit\ for\ mothers|skateboarding\ ticket\ benefits\ for\ mothers|skateboarding\ ticket\ benefit\ for\ kids|skateboarding\ ticket\ benefits\ for\ kids|skateboarding\ ticket\ benefit\ for\ children|skateboarding\ ticket\ benefits\ for\ children|skateboarding\ ticket\ benefit\ for\ seniors|skateboarding\ ticket\ benefits\ for\ seniors|skateboarding\ ticket\ benefit\ for\ retirees|skateboarding\ ticket\ benefits\ for\ retirees|skateboarding\ ticket\ benefit\ for\ veterans|skateboarding\ ticket\ benefits\ for\ veterans|skateboarding\ ticket\ benefit\ for\ spouses|skateboarding\ ticket\ benefits\ for\ spouses|skateboarding\ ticket\ benefit\ for\ partners|skateboarding\ ticket\ benefits\ for\ partners|skateboarding\ ticket\ benefit\ for\ families|skateboarding\ ticket\ benefits\ for\ families|skateboarding\ ticket\ benefit\ for\ dependents|skateboarding\ ticket\ benefits\ for\ dependents|skateboarding\ ticket\ benefit\ card|skateboarding\ ticket\ benefits\ card|skateboarding\ ticket\ benefit\ pass|skateboarding\ ticket\ benefits\ pass|skateboarding\ ticket\ benefit\ access|skateboarding\ ticket\ benefits\ access|skateboarding\ ticket\ benefit\ entry|skateboarding\ ticket\ benefits\ entry|skateboarding\ ticket\ benefit\ \$1000|skateboarding\ ticket\ benefits\ \$1000|skateboarding\ ticket\ benefit\ worth\ \$1000|skateboarding\ ticket\ benefits\ worth\ \$1000|skateboarding\ ticket\ benefit\ up\ to\ \$1000|skateboarding\ ticket\ benefits\ up\ to\ \$1000|skateboarding\ ticket\ benefit\ \$125|skateboarding\ ticket\ benefits\ \$125|skateboarding\ ticket\ benefit\ \$175|skateboarding\ ticket\ benefits\ \$175|skateboarding\ ticket\ benefit\ for\ grandparents|skateboarding\ ticket\ benefits\ for\ grandparents|skateboarding\ ticket\ benefit\ for\ toddlers|skateboarding\ ticket\ benefits\ for\ toddlers|skateboarding\ ticket\ benefit\ for\ infants|skateboarding\ ticket\ benefits\ for\ infants|skateboarding\ ticket\ benefit\ for\ babies|skateboarding\ ticket\ benefits\ for\ babies|skateboarding\ ticket\ benefit\ for\ teens|skateboarding\ ticket\ benefits\ for\ teens|skateboarding\ ticket\ benefit\ for\ teenagers|skateboarding\ ticket\ benefits\ for\ teenagers|skateboarding\ ticket\ benefit\ for\ adults|skateboarding\ ticket\ benefits\ for\ adults|skateboarding\ ticket\ benefit\ for\ women|skateboarding\ ticket\ benefits\ for\ women|skateboarding\ ticket\ benefit\ for\ men|skateboarding\ ticket\ benefits\ for\ men|skateboarding\ ticket\ benefit\ for\ girls|skateboarding\ ticket\ benefits\ for\ girls|skateboarding\ ticket\ benefit\ for\ boys|skateboarding\ ticket\ benefits\ for\ boys|skateboarding\ ticket\ benefit\ ticket|skateboarding\ ticket\ benefits\ ticket|skateboarding\ ticket\ benefits\ voucher|skateboarding\ ticket\ benefit\ membership|skateboarding\ ticket\ benefits\ membership|skateboarding\ ticket\ benefit\ subscription|skateboarding\ ticket\ benefits\ subscription|skateboarding\ ticket\ benefit\ \$1500|skateboarding\ ticket\ benefits\ \$1500|skateboarding\ ticket\ benefit\ worth\ \$1500|skateboarding\ ticket\ benefits\ worth\ \$1500|skateboarding\ ticket\ benefit\ up\ to\ \$1500|skateboarding\ ticket\ benefits\ up\ to\ \$1500|skateboarding\ ticket\ benefit\ \$225|skateboarding\ ticket\ benefits\ \$225|skateboarding\ ticket\ benefit\ \$275|skateboarding\ ticket\ benefits\ \$275|skateboarding\ ticket\ benefit\ is\ included|skateboarding\ ticket\ benefits\ are\ included|skateboarding\ ticket\ benefit\ is\ provided|skateboarding\ ticket\ benefits\ are\ provided|skateboarding\ ticket\ benefit\ \-\ included|skateboarding\ ticket\ benefits\ \-\ included|skateboarding\ ticket\ benefit\ \-\ provided|skateboarding\ ticket\ benefits\ \-\ provided|a\ monthly\ skateboarding\ ticket\ benefit|a\ monthly\ skateboarding\ ticket\ benefits|the\ monthly\ skateboarding\ ticket\ benefit|skateboarding\ ticket\ benefit\ per\ month|skateboarding\ ticket\ benefits\ per\ month|skateboarding\ ticket\ benefit\ per\ year|skateboarding\ ticket\ benefits\ per\ year|skateboarding\ ticket\ benefit\ \(worth\ \$100\)|skateboarding\ ticket\ benefits\ \(worth\ \$100\)|skateboarding\ ticket\ benefit\ \&\ more|skateboarding\ ticket\ benefits\ \&\ more|skateboarding\ ticket\ benefit\ from\ day\ one|skateboarding\ ticket\ benefits\ from\ day\ one|skateboarding\ ticket\ benefit\ for\ every\ employee|skateboarding\ ticket\ benefits\ for\ every\ employee|skateboarding\ ticket\ benefit\ for\ each\ employee|skateboarding\ ticket\ benefits\ for\ each\ employee|skateboarding\ ticket\ benefit\ for\ every\ worker|skateboarding\ ticket\ benefits\ for\ every\ worker|skateboarding\ ticket\ benefit\ for\ each\ worker|skateboarding\ ticket\ benefits\ for\ each\ worker|skateboarding\ ticket\ benefit\ for\ employee|skateboarding\ ticket\ benefits\ for\ employee|skateboarding\ ticket\ benefit\ for\ worker|skateboarding\ ticket\ benefits\ for\ worker|skateboarding\ ticket\ benefit\ for\ all\ the\ staff|skateboarding\ ticket\ benefits\ for\ all\ the\ staff|skateboarding\ ticket\ benefit\ for\ all\ the\ employees|skateboarding\ ticket\ benefits\ for\ all\ the\ employees|skateboarding\ ticket\ benefit\ perks|skateboarding\ ticket\ benefits\ perks|skateboarding\ ticket\ benefit\ weekly|skateboarding\ ticket\ benefits\ weekly|skateboarding\ ticket\ benefit\ \$700|skateboarding\ ticket\ benefits\ \$700|skateboarding\ ticket\ benefit\ \$500|skateboarding\ ticket\ benefits\ \$500|skateboarding\ ticket\ benefit\ worth\ \$950|skateboarding\ ticket\ benefits\ worth\ \$950|skateboarding\ ticket\ benefit\ worth\ \$700|skateboarding\ ticket\ benefits\ worth\ \$700|skateboarding\ ticket\ benefit\ up\ to\ \$700|skateboarding\ ticket\ benefits\ up\ to\ \$700|skateboarding\ ticket\ benefit\ for\ sons|skateboarding\ ticket\ benefits\ for\ sons|skateboarding\ ticket\ benefit\ for\ daughters|skateboarding\ ticket\ benefits\ for\ daughters|skateboarding\ ticket\ benefit\ for\ siblings|skateboarding\ ticket\ benefits\ for\ siblings|skateboarding\ ticket\ benefit\ for\ brothers|skateboarding\ ticket\ benefits\ for\ brothers|skateboarding\ ticket\ benefit\ for\ sisters|skateboarding\ ticket\ benefits\ for\ sisters|skateboarding\ ticket\ benefit\ for\ husbands|skateboarding\ ticket\ benefits\ for\ husbands|skateboarding\ ticket\ benefit\ for\ wives|skateboarding\ ticket\ benefits\ for\ wives|skateboarding\ ticket\ benefit\ for\ grandchildren|skateboarding\ ticket\ benefits\ for\ grandchildren|skateboarding\ ticket\ benefit\ for\ nieces|skateboarding\ ticket\ benefits\ for\ nieces|skateboarding\ ticket\ benefit\ for\ nephews|skateboarding\ ticket\ benefits\ for\ nephews|skateboarding\ ticket\ benefit\ for\ uncles|skateboarding\ ticket\ benefits\ for\ uncles|skateboarding\ ticket\ benefit\ for\ aunts|skateboarding\ ticket\ benefits\ for\ aunts|skateboarding\ ticket\ benefit\ for\ cousins|skateboarding\ ticket\ benefits\ for\ cousins|skateboarding\ ticket\ benefit\ wallet|skateboarding\ ticket\ benefits\ wallet|skateboarding\ ticket\ benefit\ gift|skateboarding\ ticket\ benefits\ gift|skateboarding\ ticket\ benefit\ coupon|skateboarding\ ticket\ benefits\ coupon|skateboarding\ ticket\ benefit\ deal|skateboarding\ ticket\ benefits\ deal|skateboarding\ ticket\ benefit\ credit\ card|skateboarding\ ticket\ benefits\ credit\ card|skateboarding\ ticket\ benefit\ gift\ card|skateboarding\ ticket\ benefits\ gift\ card|skateboarding\ ticket\ benefit\ \$2000|skateboarding\ ticket\ benefits\ \$2000|skateboarding\ ticket\ benefit\ worth\ \$2000|skateboarding\ ticket\ benefits\ worth\ \$2000|skateboarding\ ticket\ benefit\ up\ to\ \$2000|skateboarding\ ticket\ benefits\ up\ to\ \$2000|skateboarding\ ticket\ benefit\ \$325|skateboarding\ ticket\ benefits\ \$325|skateboarding\ ticket\ benefit\ \$375|skateboarding\ ticket\ benefits\ \$375|skateboarding\ ticket\ benefit…|skateboarding\ ticket\ benefits…|skateboarding\ ticket\ benefit\ …|skateboarding\ ticket\ benefits\ …|skateboarding\ ticket\ benefit\-|skateboarding\ ticket\ benefits\-|skateboarding\ ticket\ benefit\ \-|skateboarding\ ticket\ benefits\ \-|skateboarding\ ticket\ benefit–|skateboarding\ ticket\ benefits–|skateboarding\ ticket\ benefit—|skateboarding\ ticket\ benefits—|skateboarding\ ticket\ benefit\ wallet\ for\ employees|skateboarding\ ticket\ benefits\ wallet\ for\ employees|skateboarding\ ticket\ benefit\ wallet\ for\ staff|skateboarding\ ticket\ benefits\ wallet\ for\ staff|skateboarding\ ticket\ benefit\ for\ in\-laws|skateboarding\ ticket\ benefits\ for\ in\-laws|skateboarding\ ticket\ benefit\ for\ stepchildren|skateboarding\ ticket\ benefits\ for\ stepchildren|skateboarding\ ticket\ benefit\ for\ stepkids|skateboarding\ ticket\ benefits\ for\ stepkids|skateboarding\ ticket\ benefit\ for\ foster\ children|skateboarding\ ticket\ benefits\ for\ foster\ children|skateboarding\ ticket\ benefit\ for\ adopted\ children|skateboarding\ ticket\ benefits\ for\ adopted\ children|skateboarding\ ticket\ benefit\ for\ godchildren|skateboarding\ ticket\ benefits\ for\ godchildren|skateboarding\ ticket\ benefit\ for\ grandsons|skateboarding\ ticket\ benefits\ for\ grandsons|skateboarding\ ticket\ benefit\ for\ granddaughters|skateboarding\ ticket\ benefits\ for\ granddaughters|skateboarding\ ticket\ benefit\ for\ great\-grandchildren|skateboarding\ ticket\ benefits\ for\ great\-grandchildren|skateboarding\ ticket\ benefit\ for\ parents\-in\-law|skateboarding\ ticket\ benefits\ for\ parents\-in\-law|skateboarding\ ticket\ benefit\ for\ mothers\-in\-law|skateboarding\ ticket\ benefits\ for\ mothers\-in\-law|skateboarding\ ticket\ benefit\ for\ fathers\-in\-law|skateboarding\ ticket\ benefits\ for\ fathers\-in\-law|skateboarding\ ticket\ benefit\ for\ sisters\-in\-law|skateboarding\ ticket\ benefits\ for\ sisters\-in\-law|skateboarding\ ticket\ benefit\ for\ brothers\-in\-law|skateboarding\ ticket\ benefits\ for\ brothers\-in\-law|skateboarding\ ticket\ benefit\ check|skateboarding\ ticket\ benefits\ check|skateboarding\ ticket\ benefit\ payout|skateboarding\ ticket\ benefits\ payout|skateboarding\ ticket\ benefit\ app|skateboarding\ ticket\ benefits\ app|skateboarding\ ticket\ benefit\ portal|skateboarding\ ticket\ benefits\ portal|skateboarding\ ticket\ benefit\ account|skateboarding\ ticket\ benefits\ account|skateboarding\ ticket\ benefit\ balance|skateboarding\ ticket\ benefits\ balance|skateboarding\ ticket\ benefit\ \$2500|skateboarding\ ticket\ benefits\ \$2500|skateboarding\ ticket\ benefit\ worth\ \$2500|skateboarding\ ticket\ benefits\ worth\ \$2500|skateboarding\ ticket\ benefit\ up\ to\ \$2500|skateboarding\ ticket\ benefits\ up\ to\ \$2500|skateboarding\ ticket\ benefit\ \$100|skateboarding\ ticket\ benefits\ \$100|skateboarding\ ticket\ benefit\ \$425|skateboarding\ ticket\ benefits\ \$425|skateboarding\ ticket\ benefit\ \$475|skateboarding\ ticket\ benefits\ \$475|skateboarding\ ticket\ benefit\ each\ month|skateboarding\ ticket\ benefits\ each\ month|skateboarding\ ticket\ benefit\ every\ month|skateboarding\ ticket\ benefits\ every\ month|skateboarding\ ticket\ benefit\ each\ year|skateboarding\ ticket\ benefits\ each\ year|skateboarding\ ticket\ benefit\ every\ year|skateboarding\ ticket\ benefits\ every\ year|skateboarding\ ticket\ benefit\ each\ week|skateboarding\ ticket\ benefits\ each\ week|skateboarding\ ticket\ benefit\ every\ week|skateboarding\ ticket\ benefits\ every\ week|skateboarding\ ticket\ benefit\ each\ day|skateboarding\ ticket\ benefits\ each\ day|skateboarding\ ticket\ benefit\ every\ day|skateboarding\ ticket\ benefits\ every\ day|skateboarding\ ticket\ benefit\ per\ week|skateboarding\ ticket\ benefits\ per\ week|skateboarding\ ticket\ benefit\ per\ day|skateboarding\ ticket\ benefits\ per\ day|skateboarding\ ticket\ benefit;|skateboarding\ ticket\ benefits;|skateboarding\ ticket\ benefit,|skateboarding\ ticket\ benefits,|skateboarding\ ticket\ benefit\ check\ for\ employees|skateboarding\ ticket\ benefits\ check\ for\ employees|skateboarding\ ticket\ benefit\ account\ for\ staff|skateboarding\ ticket\ benefits\ account\ for\ staff|free\ skateboarding\ ticket\ benefits\ for\ all\ staff|free\ skateboarding\ ticket\ benefit\ for\ all\ employees|free\ skateboarding\ ticket\ benefits\ for\ all\ employees|free\ skateboarding\ ticket\ benefits\ for\ team|free\ skateboarding\ ticket\ benefit\ for\ volunteers|free\ skateboarding\ ticket\ benefits\ for\ volunteers|free\ skateboarding\ ticket\ benefit\ for\ workers|free\ skateboarding\ ticket\ benefits\ for\ workers|free\ skateboarding\ ticket\ benefit\ for\ everyone|free\ skateboarding\ ticket\ benefits\ for\ everyone|free\ skateboarding\ ticket\ benefit\ for\ team\ members|free\ skateboarding\ ticket\ benefits\ for\ team\ members|free\ skateboarding\ ticket\ benefit\ for\ colleagues|free\ skateboarding\ ticket\ benefits\ for\ colleagues|includes\ skateboarding\ ticket\ benefit\ for\ staff|includes\ skateboarding\ ticket\ benefits\ for\ staff|includes\ skateboarding\ ticket\ benefit\ for\ employees|includes\ skateboarding\ ticket\ benefits\ for\ employees|includes\ skateboarding\ ticket\ benefit\ for\ all\ staff|includes\ skateboarding\ ticket\ benefits\ for\ all\ staff|includes\ skateboarding\ ticket\ benefit\ for\ all\ employees|includes\ skateboarding\ ticket\ benefits\ for\ all\ employees|includes\ skateboarding\ ticket\ benefit\ for\ team|includes\ skateboarding\ ticket\ benefits\ for\ team|includes\ skateboarding\ ticket\ benefit\ for\ volunteers|includes\ skateboarding\ ticket\ benefits\ for\ volunteers|includes\ skateboarding\ ticket\ benefit\ for\ workers|includes\ skateboarding\ ticket\ benefits\ for\ workers|includes\ skateboarding\ ticket\ benefit\ for\ everyone|includes\ skateboarding\ ticket\ benefits\ for\ everyone|includes\ skateboarding\ ticket\ benefit\ for\ team\ members|includes\ skateboarding\ ticket\ benefits\ for\ team\ members|includes\ skateboarding\ ticket\ benefit\ for\ colleagues|includes\ skateboarding\ ticket\ benefits\ for\ colleagues|with\ skateboarding\ ticket\ benefit\ for\ staff|with\ skateboarding\ ticket\ benefits\ for\ staff|with\ skateboarding\ ticket\ benefit\ for\ employees|with\ skateboarding\ ticket\ benefits\ for\ employees|with\ skateboarding\ ticket\ benefit\ for\ all\ staff|with\ skateboarding\ ticket\ benefits\ for\ all\ staff|with\ skateboarding\ ticket\ benefit\ for\ all\ employees|with\ skateboarding\ ticket\ benefits\ for\ all\ employees|with\ skateboarding\ ticket\ benefit\ for\ team|with\ skateboarding\ ticket\ benefits\ for\ team|with\ skateboarding\ ticket\ benefit\ for\ volunteers|with\ skateboarding\ ticket\ benefits\ for\ volunteers|with\ skateboarding\ ticket\ benefit\ for\ workers|with\ skateboarding\ ticket\ benefits\ for\ workers|with\ skateboarding\ ticket\ benefit\ for\ everyone|with\ skateboarding\ ticket\ benefits\ for\ everyone|with\ skateboarding\ ticket\ benefit\ for\ team\ members|with\ skateboarding\ ticket\ benefits\ for\ team\ members|with\ skateboarding\ ticket\ benefit\ for\ colleagues|with\ skateboarding\ ticket\ benefits\ for\ colleagues|our\ skateboarding\ ticket\ benefits\ for\ employees|our\ skateboarding\ ticket\ benefit\ for\ all\ staff|our\ skateboarding\ ticket\ benefits\ for\ all\ staff|our\ skateboarding\ ticket\ benefit\ for\ all\ employees|our\ skateboarding\ ticket\ benefits\ for\ all\ employees|our\ skateboarding\ ticket\ benefits\ for\ team|our\ skateboarding\ ticket\ benefit\ for\ volunteers|our\ skateboarding\ ticket\ benefits\ for\ volunteers|our\ skateboarding\ ticket\ benefit\ for\ workers|our\ skateboarding\ ticket\ benefits\ for\ workers|our\ skateboarding\ ticket\ benefit\ for\ everyone|our\ skateboarding\ ticket\ benefits\ for\ everyone|our\ skateboarding\ ticket\ benefit\ for\ team\ members|our\ skateboarding\ ticket\ benefits\ for\ team\ members|our\ skateboarding\ ticket\ benefit\ for\ colleagues|our\ skateboarding\ ticket\ benefits\ for\ colleagues|your\ skateboarding\ ticket\ benefits\ for\ staff|your\ skateboarding\ ticket\ benefit\ for\ employees|your\ skateboarding\ ticket\ benefits\ for\ employees|your\ skateboarding\ ticket\ benefit\ for\ all\ staff|your\ skateboarding\ ticket\ benefits\ for\ all\ staff|your\ skateboarding\ ticket\ benefit\ for\ all\ employees|your\ skateboarding\ ticket\ benefits\ for\ all\ employees|your\ skateboarding\ ticket\ benefit\ for\ team|your\ skateboarding\ ticket\ benefits\ for\ team|your\ skateboarding\ ticket\ benefit\ for\ volunteers|your\ skateboarding\ ticket\ benefits\ for\ volunteers|your\ skateboarding\ ticket\ benefit\ for\ workers|your\ skateboarding\ ticket\ benefits\ for\ workers|your\ skateboarding\ ticket\ benefit\ for\ everyone|your\ skateboarding\ ticket\ benefits\ for\ everyone|your\ skateboarding\ ticket\ benefit\ for\ team\ members|your\ skateboarding\ ticket\ benefits\ for\ team\ members|your\ skateboarding\ ticket\ benefit\ for\ colleagues|your\ skateboarding\ ticket\ benefits\ for\ colleagues|skateboarding\ ticket\ benefit\ for\ widows|skateboarding\ ticket\ benefits\ for\ widows|skateboarding\ ticket\ benefit\ for\ widowers|skateboarding\ ticket\ benefits\ for\ widowers|skateboarding\ ticket\ benefit\ for\ orphans|skateboarding\ ticket\ benefits\ for\ orphans|skateboarding\ ticket\ benefit\ for\ foster\ parents|skateboarding\ ticket\ benefits\ for\ foster\ parents|skateboarding\ ticket\ benefit\ for\ single\ parents|skateboarding\ ticket\ benefits\ for\ single\ parents|skateboarding\ ticket\ benefit\ for\ new\ parents|skateboarding\ ticket\ benefits\ for\ new\ parents|skateboarding\ ticket\ benefit\ for\ expecting\ mothers|skateboarding\ ticket\ benefits\ for\ expecting\ mothers|skateboarding\ ticket\ benefit\ for\ pregnant\ women|skateboarding\ ticket\ benefits\ for\ pregnant\ women|skateboarding\ ticket\ benefit\ helpline|skateboarding\ ticket\ benefits\ helpline|skateboarding\ ticket\ benefit\ hotline|skateboarding\ ticket\ benefits\ hotline|skateboarding\ ticket\ benefit\ center|skateboarding\ ticket\ benefits\ center|skateboarding\ ticket\ benefit\ centre|skateboarding\ ticket\ benefits\ centre|skateboarding\ ticket\ benefit\ office|skateboarding\ ticket\ benefits\ office|skateboarding\ ticket\ benefit\ desk|skateboarding\ ticket\ benefits\ desk|skateboarding\ ticket\ benefit\ line|skateboarding\ ticket\ benefits\ line|skateboarding\ ticket\ benefit\ \$3000|skateboarding\ ticket\ benefits\ \$3000|skateboarding\ ticket\ benefit\ worth\ \$3000|skateboarding\ ticket\ benefits\ worth\ \$3000|skateboarding\ ticket\ benefit\ up\ to\ \$3000|skateboarding\ ticket\ benefits\ up\ to\ \$3000|skateboarding\ ticket\ benefit\ \$525|skateboarding\ ticket\ benefits\ \$525|skateboarding\ ticket\ benefit\ \$575|skateboarding\ ticket\ benefits\ \$575|skateboarding\ ticket\ benefit\ twice\ a\ month|skateboarding\ ticket\ benefits\ twice\ a\ month|skateboarding\ ticket\ benefit\ twice\ a\ year|skateboarding\ ticket\ benefits\ twice\ a\ year|skateboarding\ ticket\ benefit\ once\ a\ month|skateboarding\ ticket\ benefits\ once\ a\ month|skateboarding\ ticket\ benefit\ once\ a\ year|skateboarding\ ticket\ benefits\ once\ a\ year|skateboarding\ ticket\ benefit\.\.|skateboarding\ ticket\ benefits\.\.|free\ skateboarding\-ticket\ benefit|free\ skateboarding\-ticket\ benefits|includes\ skateboarding\-ticket\ benefit|includes\ skateboarding\-ticket\ benefits|with\ skateboarding\-ticket\ benefit|with\ skateboarding\-ticket\ benefits|our\ skateboarding\-ticket\ benefit|our\ skateboarding\-ticket\ benefits|your\ skateboarding\-ticket\ benefit|your\ skateboarding\-ticket\ benefits|a\ skateboarding\-ticket\ benefits|the\ skateboarding\-ticket\ benefit|monthly\ skateboarding\-ticket\ benefit|monthly\ skateboarding\-ticket\ benefits|annual\ skateboarding\-ticket\ benefit|annual\ skateboarding\-ticket\ benefits|generous\ skateboarding\-ticket\ benefit|generous\ skateboarding\-ticket\ benefits|paid\ skateboarding\-ticket\ benefit|paid\ skateboarding\-ticket\ benefits|skateboarding\-ticket\ benefits\ for\ employees|skateboarding\-ticket\ benefits\ for\ all\ staff|skateboarding\-ticket\ benefits\ for\ all\ employees|skateboarding\-ticket\ benefits\ for\ team|skateboarding\-ticket\ benefit\ for\ volunteers|skateboarding\-ticket\ benefits\ for\ volunteers|skateboarding\-ticket\ benefit\ for\ workers|skateboarding\-ticket\ benefits\ for\ workers|skateboarding\-ticket\ benefit\ for\ everyone|skateboarding\-ticket\ benefits\ for\ everyone|skateboarding\-ticket\ benefit\ for\ team\ members|skateboarding\-ticket\ benefits\ for\ team\ members|skateboarding\-ticket\ benefit\ for\ colleagues|skateboarding\-ticket\ benefits\ for\ colleagues|skateboarding\-ticket\ benefit\ for\ contractors|skateboarding\-ticket\ benefits\ for\ contractors|skateboarding\-ticket\ benefit\ for\ interns|skateboarding\-ticket\ benefits\ for\ interns|skateboarding\-ticket\ benefit\ package|skateboarding\-ticket\ benefits\ package|skateboarding\-ticket\ benefit\ scheme|skateboarding\-ticket\ benefits\ scheme|skateboarding\-ticket\ benefit\ policy|skateboarding\-ticket\ benefits\ policy|skateboarding\-ticket\ benefit\ perk|skateboarding\-ticket\ benefits\ perk|skateboarding\-ticket\ benefit\ options|skateboarding\-ticket\ benefits\ options|skateboarding\ ticket\ benefit\ \$3500|skateboarding\ ticket\ benefits\ \$3500|skateboarding\ ticket\ benefit\ worth\ \$3500|skateboarding\ ticket\ benefits\ worth\ \$3500|skateboarding\ ticket\ benefit\ up\ to\ \$3500|skateboarding\ ticket\ benefits\ up\ to\ \$3500|skateboarding\ ticket\ benefit\ \$625|skateboarding\ ticket\ benefits\ \$625|skateboarding\ ticket\ benefit\ \$675|skateboarding\ ticket\ benefits\ \$675|skateboarding\ ticket\ benefit\ for\ stepparents|skateboarding\ ticket\ benefits\ for\ stepparents|skateboarding\ ticket\ benefit\ for\ stepmothers|skateboarding\ ticket\ benefits\ for\ stepmothers|skateboarding\ ticket\ benefit\ for\ stepfathers|skateboarding\ ticket\ benefits\ for\ stepfathers|skateboarding\ ticket\ benefit\ for\ godparents|skateboarding\ ticket\ benefits\ for\ godparents|skateboarding\ ticket\ benefit\ for\ godmothers|skateboarding\ ticket\ benefits\ for\ godmothers|skateboarding\ ticket\ benefit\ for\ godfathers|skateboarding\ ticket\ benefits\ for\ godfathers|skateboarding\ ticket\ benefit\ for\ boyfriends|skateboarding\ ticket\ benefits\ for\ boyfriends|skateboarding\ ticket\ benefit\ for\ girlfriends|skateboarding\ ticket\ benefits\ for\ girlfriends|skateboarding\ ticket\ benefit\ marketplace|skateboarding\ ticket\ benefits\ marketplace|skateboarding\ ticket\ benefit\ store|skateboarding\ ticket\ benefits\ store|skateboarding\ ticket\ benefit\ shop|skateboarding\ ticket\ benefits\ shop|skateboarding\ ticket\ benefit\ catalog|skateboarding\ ticket\ benefits\ catalog|skateboarding\ ticket\ benefit\ catalogue|skateboarding\ ticket\ benefits\ catalogue|skateboarding\ ticket\ benefit\ directory|skateboarding\ ticket\ benefits\ directory|skateboarding\ ticket\ benefit\ guide|skateboarding\ ticket\ benefits\ guide|skateboarding\ ticket\ benefit\ handbook|skateboarding\ ticket\ benefits\ handbook|skateboarding\ ticket\ benefit\ every\ other\ month|skateboarding\ ticket\ benefits\ every\ other\ month|skateboarding\ ticket\ benefit\ every\ other\ year|skateboarding\ ticket\ benefits\ every\ other\ year|skateboarding\ ticket\ benefit\ every\ other\ week|skateboarding\ ticket\ benefits\ every\ other\ week|skateboarding\ ticket\ benefit\ twice\ weekly|skateboarding\ ticket\ benefits\ twice\ weekly|skateboarding\ ticket\ benefit\ twice\ monthly|skateboarding\ ticket\ benefits\ twice\ monthly|skateboarding\ ticket\ benefit\ twice\ yearly|skateboarding\ ticket\ benefits\ twice\ yearly|skateboarding\ ticket\ benefit\ once\ weekly|skateboarding\ ticket\ benefits\ once\ weekly|skateboarding\ ticket\ benefits\.\.\.|"skateboarding\ ticket\ benefit"|"skateboarding\ ticket\ benefits"|'skateboarding\ ticket\ benefit'|'skateboarding\ ticket\ benefits'|“skateboarding\ ticket\ benefit”|“skateboarding\ ticket\ benefits”|‘skateboarding\ ticket\ benefit’|‘skateboarding\ ticket\ benefits’|\[skateboarding\ ticket\ benefit\]|\[skateboarding\ ticket\ benefits\]|\{skateboarding\ ticket\ benefit\}|\{skateboarding\ ticket\ benefits\}|«skateboarding\ ticket\ benefit»|«skateboarding\ ticket\ benefits»|\(skateboarding\ ticket\ benefit|\(skateboarding\ ticket\ benefits|\[skateboarding\ ticket\ benefit|\[skateboarding\ ticket\ benefits|skateboarding​\ ticket\ benefit|skateboarding​\ ticket\ benefits|skateboarding\ ticket\ bene​fit|skateboarding\ ticket\ bene​fits|skateboarding‌\ ticket\ benefit|skateboarding‌\ ticket\ benefits|skateboarding\ ticket\ bene‌fit|skateboarding\ ticket\ bene‌fits|skateboarding‍\ ticket\ benefit|skateboarding‍\ ticket\ benefits|skateboarding\ ticket\ bene‍fit|skateboarding\ ticket\ bene‍fits|skateboarding­\ ticket\ benefit|skateboarding­\ ticket\ benefits|skateboarding\ ticket\ bene­fit|skateboarding\ ticket\ bene­fits|skateboarding⁠\ ticket\ benefit|skateboarding⁠\ ticket\ benefits|skateboarding\ ticket\ bene⁠fit|skateboarding\ ticket\ bene⁠fits|skateboarding﻿\ ticket\ benefit|skateboarding﻿\ ticket\ benefits|skateboarding\ ticket\ bene﻿fit|skateboarding\ ticket\ bene﻿fits|skateboarding\ ticket\ benefit\ \&\ perks|skateboarding\ ticket\ benefits\ \&\ perks|skateboarding\ ticket\ benefit\ \+\ perks|skateboarding\ ticket\ benefits\ \+\ perks|skateboarding\ ticket\ benefit\ \&\ benefits|skateboarding\ ticket\ benefits\ \&\ benefits|skateboarding\ ticket\ benefit\ \+\ benefits|skateboarding\ ticket\ benefits\ \+\ benefits|skateboarding\ ticket\ benefit\ \&\ extras|skateboarding\ ticket\ benefits\ \&\ extras|skateboarding\ ticket\ benefit\ \+\ extras|skateboarding\ ticket\ benefits\ \+\ extras|plus\ skateboarding\ ticket\ benefit|plus\ skateboarding\ ticket\ benefits|plus\ skateboarding\ ticket\ benefit\ program|plus\ skateboarding\ ticket\ benefits\ program|also\ skateboarding\ ticket\ benefit|also\ skateboarding\ ticket\ benefits|also\ skateboarding\ ticket\ benefit\ program|also\ skateboarding\ ticket\ benefits\ program|our\ skateboarding\ ticket\ benefit\ scheme|our\ skateboarding\ ticket\ benefits\ scheme|our\ skateboarding\ ticket\ benefit\ perk|our\ skateboarding\ ticket\ benefits\ perk|your\ skateboarding\ ticket\ benefits\ program|your\ skateboarding\ ticket\ benefits\ plan|your\ skateboarding\ ticket\ benefit\ package|your\ skateboarding\ ticket\ benefits\ package|your\ skateboarding\ ticket\ benefit\ scheme|your\ skateboarding\ ticket\ benefits\ scheme|your\ skateboarding\ ticket\ benefit\ perk|your\ skateboarding\ ticket\ benefits\ perk|the\ skateboarding\ ticket\ benefits\ program|the\ skateboarding\ ticket\ benefits\ scheme|the\ skateboarding\ ticket\ benefits\ perk|a\ skateboarding\ ticket\ benefits\ scheme|a\ skateboarding\ ticket\ benefits\ perk|free\ skateboarding\ ticket\ benefit\ package|free\ skateboarding\ ticket\ benefits\ package|free\ skateboarding\ ticket\ benefit\ scheme|free\ skateboarding\ ticket\ benefits\ scheme|free\ skateboarding\ ticket\ benefit\ perk|free\ skateboarding\ ticket\ benefits\ perk|staff\ skateboarding\ ticket\ benefits\ program|staff\ skateboarding\ ticket\ benefit\ plan|staff\ skateboarding\ ticket\ benefits\ plan|staff\ skateboarding\ ticket\ benefit\ package|staff\ skateboarding\ ticket\ benefits\ package|staff\ skateboarding\ ticket\ benefit\ scheme|staff\ skateboarding\ ticket\ benefits\ scheme|staff\ skateboarding\ ticket\ benefit\ perk|staff\ skateboarding\ ticket\ benefits\ perk|employee\ skateboarding\ ticket\ benefits\ plan|employee\ skateboarding\ ticket\ benefit\ package|employee\ skateboarding\ ticket\ benefits\ package|employee\ skateboarding\ ticket\ benefit\ scheme|employee\ skateboarding\ ticket\ benefits\ scheme|employee\ skateboarding\ ticket\ benefit\ perk|employee\ skateboarding\ ticket\ benefits\ perk|monthly\ skateboarding\ ticket\ benefit\ scheme|monthly\ skateboarding\ ticket\ benefits\ scheme|monthly\ skateboarding\ ticket\ benefit\ perk|monthly\ skateboarding\ ticket\ benefits\ perk|annual\ skateboarding\ ticket\ benefits\ program|annual\ skateboarding\ ticket\ benefits\ plan|annual\ skateboarding\ ticket\ benefits\ package|annual\ skateboarding\ ticket\ benefit\ scheme|annual\ skateboarding\ ticket\ benefits\ scheme|annual\ skateboarding\ ticket\ benefit\ perk|annual\ skateboarding\ ticket\ benefits\ perk|generous\ skateboarding\ ticket\ benefits\ plan|generous\ skateboarding\ ticket\ benefits\ package|generous\ skateboarding\ ticket\ benefit\ scheme|generous\ skateboarding\ ticket\ benefits\ scheme|generous\ skateboarding\ ticket\ benefit\ perk|generous\ skateboarding\ ticket\ benefits\ perk|paid\ skateboarding\ ticket\ benefit\ program|paid\ skateboarding\ ticket\ benefits\ program|paid\ skateboarding\ ticket\ benefit\ plan|paid\ skateboarding\ ticket\ benefits\ plan|paid\ skateboarding\ ticket\ benefit\ package|paid\ skateboarding\ ticket\ benefits\ package|paid\ skateboarding\ ticket\ benefit\ scheme|paid\ skateboarding\ ticket\ benefits\ scheme|paid\ skateboarding\ ticket\ benefit\ perk|paid\ skateboarding\ ticket\ benefits\ perk|includes\ skateboarding\ ticket\ benefit\ program|includes\ skateboarding\ ticket\ benefits\ program|includes\ skateboarding\ ticket\ benefit\ plan|includes\ skateboarding\ ticket\ benefits\ plan|includes\ skateboarding\ ticket\ benefit\ package|includes\ skateboarding\ ticket\ benefits\ package|includes\ skateboarding\ ticket\ benefit\ scheme|includes\ skateboarding\ ticket\ benefits\ scheme|includes\ skateboarding\ ticket\ benefit\ perk|includes\ skateboarding\ ticket\ benefits\ perk|with\ skateboarding\ ticket\ benefit\ program|with\ skateboarding\ ticket\ benefits\ program|with\ skateboarding\ ticket\ benefit\ plan|with\ skateboarding\ ticket\ benefits\ plan|with\ skateboarding\ ticket\ benefit\ package|with\ skateboarding\ ticket\ benefits\ package|with\ skateboarding\ ticket\ benefit\ scheme|with\ skateboarding\ ticket\ benefits\ scheme|with\ skateboarding\ ticket\ benefit\ perk|with\ skateboarding\ ticket\ benefits\ perk|skateboarding\ ticket\ benefit\ for\ fiances|skateboarding\ ticket\ benefits\ for\ fiances|skateboarding\ ticket\ benefit\ for\ fiancees|skateboarding\ ticket\ benefits\ for\ fiancees|skateboarding\ ticket\ benefit\ for\ roommates|skateboarding\ ticket\ benefits\ for\ roommates|skateboarding\ ticket\ benefit\ for\ housemates|skateboarding\ ticket\ benefits\ for\ housemates|skateboarding\ ticket\ benefit\ for\ neighbors|skateboarding\ ticket\ benefits\ for\ neighbors|skateboarding\ ticket\ benefit\ for\ neighbours|skateboarding\ ticket\ benefits\ for\ neighbours|skateboarding\ ticket\ benefit\ for\ guests|skateboarding\ ticket\ benefits\ for\ guests|skateboarding\ ticket\ benefit\ for\ visitors|skateboarding\ ticket\ benefits\ for\ visitors|skateboarding\ ticket\ benefit\ lounge|skateboarding\ ticket\ benefits\ lounge|skateboarding\ ticket\ benefit\ room|skateboarding\ ticket\ benefits\ room|skateboarding\ ticket\ benefit\ space|skateboarding\ ticket\ benefits\ space|skateboarding\ ticket\ benefit\ area|skateboarding\ ticket\ benefits\ area|skateboarding\ ticket\ benefit\ zone|skateboarding\ ticket\ benefits\ zone|skateboarding\ ticket\ benefit\ corner|skateboarding\ ticket\ benefits\ corner|skateboarding\ ticket\ benefit\ hub|skateboarding\ ticket\ benefits\ hub|skateboarding\ ticket\ benefit\ club|skateboarding\ ticket\ benefits\ club|skateboarding\ ticket\ benefit\ \$4000|skateboarding\ ticket\ benefits\ \$4000|skateboarding\ ticket\ benefit\ worth\ \$4000|skateboarding\ ticket\ benefits\ worth\ \$4000|skateboarding\ ticket\ benefit\ up\ to\ \$4000|skateboarding\ ticket\ benefits\ up\ to\ \$4000|skateboarding\ ticket\ benefit\ \$725|skateboarding\ ticket\ benefits\ \$725|skateboarding\ ticket\ benefit\ \$775|skateboarding\ ticket\ benefits\ \$775|skateboarding\ ticket\ benefit\ every\ fortnight|skateboarding\ ticket\ benefits\ every\ fortnight|skateboarding\ ticket\ benefit\ fortnightly|skateboarding\ ticket\ benefits\ fortnightly|skateboarding\ ticket\ benefit\ biweekly|skateboarding\ ticket\ benefits\ biweekly|skateboarding\ ticket\ benefit\ every\ two\ weeks|skateboarding\ ticket\ benefits\ every\ two\ weeks|skateboarding\ ticket\ benefit\ every\ two\ months|skateboarding\ ticket\ benefits\ every\ two\ months|skateboarding\ ticket\ benefit\~|skateboarding\ ticket\ benefits\~|skateboarding\ ticket\ benefit\*|skateboarding\ ticket\ benefits\*|skateboarding\ ticket\ benefit\ for\ landlords|skateboarding\ ticket\ benefits\ for\ landlords|skateboarding\ ticket\ benefit\ for\ landladies|skateboarding\ ticket\ benefits\ for\ landladies|skateboarding\ ticket\ benefit\ for\ tenants|skateboarding\ ticket\ benefits\ for\ tenants|skateboarding\ ticket\ benefit\ for\ renters|skateboarding\ ticket\ benefits\ for\ renters|skateboarding\ ticket\ benefit\ for\ homeowners|skateboarding\ ticket\ benefits\ for\ homeowners|skateboarding\ ticket\ benefit\ for\ residents|skateboarding\ ticket\ benefits\ for\ residents|skateboarding\ ticket\ benefit\ for\ occupants|skateboarding\ ticket\ benefits\ for\ occupants|skateboarding\ ticket\ benefit\ for\ dwellers|skateboarding\ ticket\ benefits\ for\ dwellers|skateboarding\ ticket\ benefit\ for\ lodgers|skateboarding\ ticket\ benefits\ for\ lodgers|skateboarding\ ticket\ benefit\ for\ boarders|skateboarding\ ticket\ benefits\ for\ boarders|skateboarding\ ticket\ benefit\ arena|skateboarding\ ticket\ benefits\ arena|skateboarding\ ticket\ benefit\ stadium|skateboarding\ ticket\ benefits\ stadium|skateboarding\ ticket\ benefit\ venue|skateboarding\ ticket\ benefits\ venue|skateboarding\ ticket\ benefit\ campus|skateboarding\ ticket\ benefits\ campus|skateboarding\ ticket\ benefit\ facility|skateboarding\ ticket\ benefits\ facility|skateboarding\ ticket\ benefit\ complex|skateboarding\ ticket\ benefits\ complex|skateboarding\ ticket\ benefit\ pavilion|skateboarding\ ticket\ benefits\ pavilion|skateboarding\ ticket\ benefit\ terrace|skateboarding\ ticket\ benefits\ terrace|skateboarding\ ticket\ benefit\ balcony|skateboarding\ ticket\ benefits\ balcony|skateboarding\ ticket\ benefit\ deck|skateboarding\ ticket\ benefits\ deck|skateboarding\ ticket\ benefit\ patio|skateboarding\ ticket\ benefits\ patio|skateboarding\ ticket\ benefit\ \$4500|skateboarding\ ticket\ benefits\ \$4500|skateboarding\ ticket\ benefit\ worth\ \$4500|skateboarding\ ticket\ benefits\ worth\ \$4500|skateboarding\ ticket\ benefit\ up\ to\ \$4500|skateboarding\ ticket\ benefits\ up\ to\ \$4500|skateboarding\ ticket\ benefit\ \$825|skateboarding\ ticket\ benefits\ \$825|skateboarding\ ticket\ benefit\ \$875|skateboarding\ ticket\ benefits\ \$875|skateboarding\ ticket\ benefit\ each\ quarter|skateboarding\ ticket\ benefits\ each\ quarter|skateboarding\ ticket\ benefit\ per\ quarter|skateboarding\ ticket\ benefits\ per\ quarter|skateboarding\ ticket\ benefit\ every\ semester|skateboarding\ ticket\ benefits\ every\ semester|skateboarding\ ticket\ benefit\ each\ semester|skateboarding\ ticket\ benefits\ each\ semester|skateboarding\ ticket\ benefit\ per\ semester|skateboarding\ ticket\ benefits\ per\ semester|skateboarding\ ticket\ benefit\ every\ trimester|skateboarding\ ticket\ benefits\ every\ trimester|skateboarding\ ticket\ benefit\^|skateboarding\ ticket\ benefits\^|skateboarding\ ticket\ benefit\#|skateboarding\ ticket\ benefits\#|skateboarding\ ticket\ benefit@|skateboarding\ ticket\ benefits@|•skateboarding\ ticket\ benefit|•skateboarding\ ticket\ benefits|\*\ skateboarding\ ticket\ benefit|\*\ skateboarding\ ticket\ benefits|>\ skateboarding\ ticket\ benefit|>\ skateboarding\ ticket\ benefits|—\ skateboarding\ ticket\ benefit|—\ skateboarding\ ticket\ benefits|–\ skateboarding\ ticket\ benefit|–\ skateboarding\ ticket\ benefits|enjoy\ skateboarding\ ticket\ benefit|enjoy\ skateboarding\ ticket\ benefits|enjoy\ skateboarding\ ticket\ benefit\ program|enjoy\ skateboarding\ ticket\ benefits\ program|get\ skateboarding\ ticket\ benefit|get\ skateboarding\ ticket\ benefits|get\ skateboarding\ ticket\ benefit\ program|get\ skateboarding\ ticket\ benefits\ program|receive\ skateboarding\ ticket\ benefit|receive\ skateboarding\ ticket\ benefits|receive\ skateboarding\ ticket\ benefit\ program|receive\ skateboarding\ ticket\ benefits\ program|offering\ skateboarding\ ticket\ benefit|offering\ skateboarding\ ticket\ benefits|offering\ skateboarding\ ticket\ benefit\ program|offering\ skateboarding\ ticket\ benefits\ program|providing\ skateboarding\ ticket\ benefit|providing\ skateboarding\ ticket\ benefits|providing\ skateboarding\ ticket\ benefit\ program|providing\ skateboarding\ ticket\ benefits\ program|featuring\ skateboarding\ ticket\ benefit|featuring\ skateboarding\ ticket\ benefits|featuring\ skateboarding\ ticket\ benefit\ program|featuring\ skateboarding\ ticket\ benefits\ program|skateboarding\ ticket\ benefit\ \&\ rewards|skateboarding\ ticket\ benefits\ \&\ rewards|skateboarding\ ticket\ benefit\ \+\ rewards|skateboarding\ ticket\ benefits\ \+\ rewards|skateboarding\ ticket\ benefit\ \&\ savings|skateboarding\ ticket\ benefits\ \&\ savings|skateboarding\ ticket\ benefit\ \+\ savings|skateboarding\ ticket\ benefits\ \+\ savings|skateboarding\ ticket\ benefit\ \&\ discounts|skateboarding\ ticket\ benefits\ \&\ discounts|skateboarding\ ticket\ benefit\ \+\ discounts|skateboarding\ ticket\ benefits\ \+\ discounts|‹skateboarding\ ticket\ benefit›|‹skateboarding\ ticket\ benefits›|„skateboarding\ ticket\ benefit“|„skateboarding\ ticket\ benefits“|〈skateboarding\ ticket\ benefit〉|〈skateboarding\ ticket\ benefits〉|​skateboarding\ ticket\ benefit|​skateboarding\ ticket\ benefits|skateboarding\ ticket\ benefit​|skateboarding\ ticket\ benefits​|⁠skateboarding\ ticket\ benefit|⁠skateboarding\ ticket\ benefits|skateboarding\ ticket\ benefit⁠|skateboarding\ ticket\ benefits⁠|﻿skateboarding\ ticket\ benefit|﻿skateboarding\ ticket\ benefits|skateboarding\ ticket\ benefit﻿|skateboarding\ ticket\ benefits﻿|great\ skateboarding\ ticket\ benefit|great\ skateboarding\ ticket\ benefits|great\ skateboarding\ ticket\ benefit\ program|discounted\ skateboarding\ ticket\ benefit|discounted\ skateboarding\ ticket\ benefits|discounted\ skateboarding\ ticket\ benefit\ program|employer\-paid\ skateboarding\ ticket\ benefit|employer\-paid\ skateboarding\ ticket\ benefits|employer\-paid\ skateboarding\ ticket\ benefit\ program|company\-paid\ skateboarding\ ticket\ benefit|company\-paid\ skateboarding\ ticket\ benefits|company\-paid\ skateboarding\ ticket\ benefit\ program|exclusive\ skateboarding\ ticket\ benefit|exclusive\ skateboarding\ ticket\ benefits|exclusive\ skateboarding\ ticket\ benefit\ program|premium\ skateboarding\ ticket\ benefit|premium\ skateboarding\ ticket\ benefits|premium\ skateboarding\ ticket\ benefit\ program|skateboarding\ ticket\ benefit\ after\ probation|skateboarding\ ticket\ benefits\ after\ probation|skateboarding\ ticket\ benefit\ for\ part\-time\ employees|skateboarding\ ticket\ benefits\ for\ part\-time\ employees|skateboarding\ ticket\ benefit\ for\ full\-time\ employees|skateboarding\ ticket\ benefits\ for\ full\-time\ employees|skateboarding\ ticket\ benefit\?\?|skateboarding\ ticket\ benefits\?\?|skateboarding\ ticket\ benefits!\?|skateboarding\ ticket\ benefit\ for\ customers|skateboarding\ ticket\ benefits\ for\ customers|skateboarding\ ticket\ benefit\ for\ clients|skateboarding\ ticket\ benefits\ for\ clients|skateboarding\ ticket\ benefits\ for\ members|skateboarding\ ticket\ benefit\ for\ subscribers|skateboarding\ ticket\ benefits\ for\ subscribers|skateboarding\ ticket\ benefit\ for\ patrons|skateboarding\ ticket\ benefits\ for\ patrons|skateboarding\ ticket\ benefit\ for\ shoppers|skateboarding\ ticket\ benefits\ for\ shoppers|skateboarding\ ticket\ benefit\ for\ buyers|skateboarding\ ticket\ benefits\ for\ buyers|skateboarding\ ticket\ benefit\ for\ users|skateboarding\ ticket\ benefits\ for\ users|skateboarding\ ticket\ benefit\ studio|skateboarding\ ticket\ benefits\ studio|skateboarding\ ticket\ benefit\ gymnasium|skateboarding\ ticket\ benefits\ gymnasium|skateboarding\ ticket\ benefit\ courtyard|skateboarding\ ticket\ benefits\ courtyard|skateboarding\ ticket\ benefit\ garden|skateboarding\ ticket\ benefits\ garden|skateboarding\ ticket\ benefit\ rooftop|skateboarding\ ticket\ benefits\ rooftop|skateboarding\ ticket\ benefit\ clubhouse|skateboarding\ ticket\ benefits\ clubhouse|skateboarding\ ticket\ benefit\ lodge|skateboarding\ ticket\ benefits\ lodge|skateboarding\ ticket\ benefit\ resort|skateboarding\ ticket\ benefits\ resort|skateboarding\ ticket\ benefit\ \$5000|skateboarding\ ticket\ benefits\ \$5000|skateboarding\ ticket\ benefit\ worth\ \$5000|skateboarding\ ticket\ benefits\ worth\ \$5000|skateboarding\ ticket\ benefit\ up\ to\ \$5000|skateboarding\ ticket\ benefits\ up\ to\ \$5000|skateboarding\ ticket\ benefit\ \$925|skateboarding\ ticket\ benefits\ \$925|skateboarding\ ticket\ benefit\ \$975|skateboarding\ ticket\ benefits\ \$975|skateboarding\ ticket\ benefit\ per\ annum|skateboarding\ ticket\ benefits\ per\ annum|skateboarding\ ticket\ benefit\ each\ trimester|skateboarding\ ticket\ benefits\ each\ trimester|skateboarding\ ticket\ benefit\ per\ trimester|skateboarding\ ticket\ benefits\ per\ trimester|skateboarding\ ticket\ benefit\ every\ academic\ year|skateboarding\ ticket\ benefits\ every\ academic\ year|skateboarding\ ticket\ benefit\ each\ academic\ year|skateboarding\ ticket\ benefits\ each\ academic\ year|claim\ skateboarding\ ticket\ benefit|claim\ skateboarding\ ticket\ benefits|redeem\ skateboarding\ ticket\ benefit|redeem\ skateboarding\ ticket\ benefits|unlock\ skateboarding\ ticket\ benefit|unlock\ skateboarding\ ticket\ benefits|access\ skateboarding\ ticket\ benefit|access\ skateboarding\ ticket\ benefits|explore\ skateboarding\ ticket\ benefit|explore\ skateboarding\ ticket\ benefits|discover\ skateboarding\ ticket\ benefit|discover\ skateboarding\ ticket\ benefits|skateboarding\ ticket\ benefit\ \&\ bonuses|skateboarding\ ticket\ benefits\ \&\ bonuses|skateboarding\ ticket\ benefit\ \+\ bonuses|skateboarding\ ticket\ benefits\ \+\ bonuses|skateboarding\ ticket\ benefit\ \&\ offers|skateboarding\ ticket\ benefits\ \&\ offers|skateboarding\ ticket\ benefit\ \+\ offers|skateboarding\ ticket\ benefits\ \+\ offers|skateboarding\ ticket\ benefit\ \&\ deals|skateboarding\ ticket\ benefits\ \&\ deals|skateboarding\ ticket\ benefit\ \+\ deals|skateboarding\ ticket\ benefits\ \+\ deals|《skateboarding\ ticket\ benefit》|《skateboarding\ ticket\ benefits》|「skateboarding\ ticket\ benefit」|「skateboarding\ ticket\ benefits」|【skateboarding\ ticket\ benefit】|【skateboarding\ ticket\ benefits】|skateboarding\ ticket\ benefit%|skateboarding\ ticket\ benefits%|amazing\ skateboarding\ ticket\ benefit|amazing\ skateboarding\ ticket\ benefits|amazing\ skateboarding\ ticket\ benefit\ program|wonderful\ skateboarding\ ticket\ benefit|wonderful\ skateboarding\ ticket\ benefits|wonderful\ skateboarding\ ticket\ benefit\ program|outstanding\ skateboarding\ ticket\ benefit|outstanding\ skateboarding\ ticket\ benefits|outstanding\ skateboarding\ ticket\ benefit\ program|exceptional\ skateboarding\ ticket\ benefit|exceptional\ skateboarding\ ticket\ benefits|exceptional\ skateboarding\ ticket\ benefit\ program|special\ skateboarding\ ticket\ benefit|special\ skateboarding\ ticket\ benefits|special\ skateboarding\ ticket\ benefit\ program|unique\ skateboarding\ ticket\ benefit|unique\ skateboarding\ ticket\ benefits|unique\ skateboarding\ ticket\ benefit\ program|\$200\ skateboarding\ ticket\ benefit|\$200\ skateboarding\ ticket\ benefits|\$500\ skateboarding\ ticket\ benefit|\$500\ skateboarding\ ticket\ benefits|skateboarding\ ticket\ benefit\ on\ fridays|skateboarding\ ticket\ benefits\ on\ fridays|skateboarding\ ticket\ benefit\ on\ weekends|skateboarding\ ticket\ benefits\ on\ weekends|skateboarding\ ticket\ benefit\ every\ friday|skateboarding\ ticket\ benefit\ each\ friday|skateboarding\ ticket\ benefit\ for\ athletes|skateboarding\ ticket\ benefits\ for\ athletes|skateboarding\ ticket\ benefit\ for\ players|skateboarding\ ticket\ benefits\ for\ players|skateboarding\ ticket\ benefit\ for\ coaches|skateboarding\ ticket\ benefits\ for\ coaches|skateboarding\ ticket\ benefit\ for\ referees|skateboarding\ ticket\ benefits\ for\ referees|skateboarding\ ticket\ benefit\ for\ spectators|skateboarding\ ticket\ benefits\ for\ spectators|skateboarding\ ticket\ benefit\ for\ fans|skateboarding\ ticket\ benefits\ for\ fans|skateboarding\ ticket\ benefit\ for\ supporters|skateboarding\ ticket\ benefits\ for\ supporters|skateboarding\ ticket\ benefit\ field|skateboarding\ ticket\ benefits\ field|skateboarding\ ticket\ benefit\ pitch|skateboarding\ ticket\ benefits\ pitch|skateboarding\ ticket\ benefit\ rink|skateboarding\ ticket\ benefits\ rink|skateboarding\ ticket\ benefit\ pool|skateboarding\ ticket\ benefits\ pool|skateboarding\ ticket\ benefit\ track|skateboarding\ ticket\ benefits\ track|skateboarding\ ticket\ benefit\ trail|skateboarding\ ticket\ benefits\ trail|skateboarding\ ticket\ benefit\ beach|skateboarding\ ticket\ benefits\ beach|skateboarding\ ticket\ benefit\ \$5500|skateboarding\ ticket\ benefits\ \$5500|skateboarding\ ticket\ benefit\ worth\ \$5500|skateboarding\ ticket\ benefits\ worth\ \$5500|skateboarding\ ticket\ benefit\ up\ to\ \$5500|skateboarding\ ticket\ benefits\ up\ to\ \$5500|skateboarding\ ticket\ benefit\ \$1025|skateboarding\ ticket\ benefits\ \$1025|skateboarding\ ticket\ benefit\ \$1075|skateboarding\ ticket\ benefits\ \$1075|skateboarding\ ticket\ benefit\ each\ season|skateboarding\ ticket\ benefits\ each\ season|skateboarding\ ticket\ benefit\ per\ season|skateboarding\ ticket\ benefits\ per\ season|skateboarding\ ticket\ benefit\ every\ term|skateboarding\ ticket\ benefits\ every\ term|skateboarding\ ticket\ benefit\ each\ term|skateboarding\ ticket\ benefits\ each\ term|skateboarding\ ticket\ benefit\ per\ term|skateboarding\ ticket\ benefits\ per\ term|join\ skateboarding\ ticket\ benefit|join\ skateboarding\ ticket\ benefits|try\ skateboarding\ ticket\ benefit|try\ skateboarding\ ticket\ benefits|book\ skateboarding\ ticket\ benefit|book\ skateboarding\ ticket\ benefits|reserve\ skateboarding\ ticket\ benefit|reserve\ skateboarding\ ticket\ benefits|schedule\ skateboarding\ ticket\ benefit|schedule\ skateboarding\ ticket\ benefits|attend\ skateboarding\ ticket\ benefit|attend\ skateboarding\ ticket\ benefits|skateboarding\ ticket\ benefit\ \&\ prizes|skateboarding\ ticket\ benefits\ \&\ prizes|skateboarding\ ticket\ benefit\ \+\ prizes|skateboarding\ ticket\ benefits\ \+\ prizes|skateboarding\ ticket\ benefit\ \&\ gifts|skateboarding\ ticket\ benefits\ \&\ gifts|skateboarding\ ticket\ benefit\ \+\ gifts|skateboarding\ ticket\ benefits\ \+\ gifts|skateboarding\ ticket\ benefit\ \&\ treats|skateboarding\ ticket\ benefits\ \&\ treats|skateboarding\ ticket\ benefit\ \+\ treats|skateboarding\ ticket\ benefits\ \+\ treats|〔skateboarding\ ticket\ benefit〕|〔skateboarding\ ticket\ benefits〕|『skateboarding\ ticket\ benefit』|『skateboarding\ ticket\ benefits』|skateboarding\ ticket\ benefit_|skateboarding\ ticket\ benefits_|skateboarding\ ticket\ benefit>|skateboarding\ ticket\ benefits>)[.!)]?$/.test(x));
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
