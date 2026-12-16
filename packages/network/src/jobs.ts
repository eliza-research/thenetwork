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
  const list = (s: string) => s.split(/,|\band\b|\/|;/i).map(x => x.trim().toLowerCase().replace(/[^\S\uFEFF]+/g, " ")).map(x => x.replace(/^(?:(?:at\s+least|minimum(?:\s+of)?|min\.?)\s+)?(?:\d+(?:\s*(?:[-\u2013\u2014]|to)\s*\d+)?\+?|(?:one|two|three|four|five|six|seven|eight|nine|ten)\+?)\s*(?:years?|yrs?)['\u2019]?(?:\s+of)?\s+experience(?:\s+in\s+(.+))?$/, (_, skill?: string) => skill ?? "")).filter(x => x && x.length <= 40 && !/^(?:a|an|the|some)$/.test(x) && !/^(?:locking\ ticket\ benefit|locking\ ticket\ benefit\ program|locking\ ticket\ provided\ benefit|locking\ ticket\ allowance\ benefit|locking\ ticket\ stipend\ benefit|locking\ ticket\ coverage\ benefit|locking\ ticket\ perk\ benefit\ program|locking\ ticket\ access\ benefit\ program|locking\ ticket\ benefit\ provided|employee\ locking\ ticket\ benefit|locking\ ticket\ benefit\ program\ provided|locking\ ticket\ benefits|locking\ ticket\ benefit\ included|locking\ ticket\ benefit\ package|includes\ locking\ ticket\ benefit|free\ locking\ ticket\ benefit|locking\ ticket\ benefit\-program|locking\-ticket\ benefit\-program|locking\ ticket\ benefit\ plan|locking\ ticket\ benefit\ offered|locking\ ticket\ benefits\ program|locking\ ticket\-benefit|locking\-ticket\ benefit|locking\-ticket\-benefit|locking\ ticket\-benefit\ program|locking\ ticket\ benefits\ package|employee\ locking\ ticket\ benefits|locking\ ticket\ benefits\ included|locking\-ticket\ benefits|locking\ ticket\ benefits\ plan|locking\ ticket\ benefits\ offered|includes\ locking\ ticket\ benefits|free\ locking\ ticket\ benefits|a\ locking\ ticket\ benefit|the\ locking\ ticket\ benefit|\(locking\ ticket\ benefit\)|locking\ ticket\ benefit\?|locking\ ticket\ benefit:|locking\ ticket\ benefits\ program\ provided|locking–ticket\ benefit|a\ locking\ ticket\ benefits|the\ locking\ ticket\ benefits|free\ locking\ ticket\ benefits\ program|includes\ locking\ ticket\ benefit\ program|free\ locking\ ticket\ benefit\ program|locking\ ticket\ benefit\ available|locking\ ticket\ benefits\ available|employee\ locking\ ticket\ benefits\ program|our\ locking\ ticket\ benefit|with\ locking\ ticket\ benefit|locking\ ticket–benefit|locking\ ticket\ benefit\ for\ employees|locking\ ticket\ benefits\ for\ employees|locking\ ticket\ benefit\ for\ all\ employees|locking\ ticket\ benefit\ for\ staff|locking\ ticket\ benefits\ for\ staff|locking\ ticket\ benefit\ for\ all\ staff|locking\ ticket\ benefits\ for\ all\ staff|locking—ticket\ benefit|locking\ ticket—benefit|locking—ticket\ benefits|locking\ ticket—benefits|locking–ticket\ benefits|locking\ ticket–benefits|locking\ ticket\-benefits|locking\-ticket\-benefits|locking\ ticket\-benefits\ program|locking\-ticket\ benefits\ program|locking\ ticket\ benefits\ for\ all\ employees|locking\-ticket\ benefit\ program|locking\-ticket\ benefit\ plan|locking\-ticket\ benefits\ plan|locking\ ticket\ benefit\ programs|locking\ ticket\ benefits\ programs|locking\ ticket\ benefits\-program|locking–ticket\ benefit\ program|locking—ticket\ benefit\ program|a\ locking\ ticket\ benefit\ program|the\ locking\ ticket\ benefit\ program|a\ locking\ ticket\ benefits\ program|locking–ticket–benefit|locking–ticket–benefits|locking—ticket—benefit|locking\ ticket\ benefit\ for\ team|locking\ ticket\ benefits\ for\ team|locking\ ticket\ benefit\ for\ the\ team|locking\ ticket\ benefits\ for\ the\ team|including\ locking\ ticket\ benefit|including\ locking\ ticket\ benefits|includes\ a\ locking\ ticket\ benefit|includes\ the\ locking\ ticket\ benefit|including\ a\ locking\ ticket\ benefit|including\ the\ locking\ ticket\ benefit|your\ locking\ ticket\ benefit|locking\ ticket\ benefit\ packages|locking\ ticket\ benefit\ plans|locking\ ticket\ benefits\ packages|locking\ ticket\ benefits\ plans|locking\ ticket\ benefit\ for\ everyone|locking\ ticket\ benefits\ for\ everyone|locking\ ticket\ benefit\ for\ members|locking\ ticket\ benefit\ for\ workers|locking—ticket—benefits|locking\ ticket\ benefit\ for\ team\ members|locking\ ticket\ benefits\ for\ team\ members|locking\ ticket\ benefit\ for\ colleagues|locking\ ticket\ benefits\ for\ colleagues|locking\ ticket\ benefit\ for\ teammates|locking\ ticket\ benefits\ for\ teammates|locking\ ticket\ benefits\ for\ workers|locking\ ticket\ benefit\ for\ all\ workers|locking\ ticket\ benefit\ for\ personnel|locking\ ticket\ benefits\ for\ personnel|locking\ ticket\ benefits\ for\ all\ workers|locking\ ticket\ benefit\ for\ all\ teammates|locking\ ticket\ benefit\ for\ all\ personnel|locking\ ticket\ benefits\ for\ all\ members|locking\ ticket\ benefit\ for\ all\ members|locking\ ticket\ benefit\ program\ for\ employees|locking\ ticket\ benefits\ program\ for\ employees|locking\ ticket\ benefit\ plan\ for\ staff|locking\ ticket\ benefits\ plan\ for\ staff|locking\ ticket\ benefit\ program\ for\ staff|locking\ ticket\ benefit\ plan\ for\ employees|locking\ ticket\ benefits\ program\ for\ staff|locking\ ticket\ benefits\ plan\ for\ employees|locking\ ticket\ benefit\ for\ our\ staff|locking\ ticket\ benefits\ for\ our\ staff|locking\ ticket\ benefit\ for\ our\ team|locking\ ticket\ benefits\ for\ our\ team|locking\ ticket\ benefit\ for\ our\ employees|employee\ locking\ ticket\ benefit\ program|employee\ locking\ ticket\ benefit\ plan|employees\ locking\ ticket\ benefit\ program|staff\ locking\ ticket\ benefit\ program|monthly\ locking\ ticket\ benefit|monthly\ locking\ ticket\ benefits|monthly\ locking\ ticket\ benefit\ program|monthly\ locking\ ticket\ benefits\ program|monthly\ locking\ ticket\ benefit\ plan|monthly\ locking\ ticket\ benefits\ plan|free\ locking\ ticket\ benefit\ plan|free\ locking\ ticket\ benefits\ plan|locking\ ticket\ benefit\ plan\ provided|locking\ ticket\ benefits\ plan\ provided|locking\ ticket\ benefit\ package\ provided|our\ locking\ ticket\ benefits|locking\-ticket\ benefit\ for\ staff|locking\-ticket\ benefits\ for\ staff|locking\-ticket\ benefit\ for\ employees|locking\-ticket\ benefit\ for\ team|locking\-ticket\ benefit\ for\ all\ employees|locking\-ticket\ benefit\ for\ all\ staff|locking\ ticket\ benefit\ for\ contractors|locking\ ticket\ benefits\ for\ contractors|locking\ ticket\ benefit\ scheme|locking\ ticket\ benefits\ scheme|a\ locking\-ticket\-benefit|a\ locking\-ticket\ benefit|a\ locking\ ticket\-benefit|the\ locking\-ticket\-benefit|the\ locking\-ticket\ benefits|the\ locking\ ticket\-benefits|the\ locking\-ticket\-benefits|locking\-ticket\ benefits\ programs|locking\-ticket\-benefits\ programs|locking\ ticket\-benefits\ programs|annual\ locking\ ticket\ benefit|annual\ locking\ ticket\ benefits|annual\ locking\ ticket\ benefit\ program|annual\ locking\ ticket\ benefit\ plan|locking\ ticket\ benefit\ for\ interns|locking\ ticket\ benefits\ for\ interns|locking\ ticket\ benefit\ program\ for\ interns|generous\ locking\ ticket\ benefit|generous\ locking\ ticket\ benefits|locking\ ticket\ benefit\ for\ you|locking\ ticket\ benefits\ for\ you|with\ a\ locking\ ticket\ benefit|with\ a\ locking\ ticket\ benefits|locking\ ticket\ benefit\ program\ for\ team|locking\ ticket\ benefits\ program\ for\ team|locking\ ticket\ benefit\ plan\ for\ team|locking\ ticket\ benefits\ plan\ for\ team|locking\ ticket\ benefit\ program\ for\ the\ team|locking\ ticket\ benefit\ plan\ for\ the\ team|locking\ ticket\ benefit\ program\ for\ our\ team|locking\ ticket\ benefit\ plan\ for\ our\ team|locking\ ticket\ benefit\ package\ for\ team|locking\ ticket\ benefits\ package\ for\ team|locking\ ticket\ benefit\ programs\ for\ team|locking\ ticket\ benefit\ plans\ for\ team|locking\ ticket\ benefit\ for\ new\ hires|locking\ ticket\ benefits\ for\ new\ hires|locking\ ticket\ benefit\ program\ for\ new\ hires|quarterly\ locking\ ticket\ benefit|quarterly\ locking\ ticket\ benefits|quarterly\ locking\ ticket\ benefit\ program|quarterly\ locking\ ticket\ benefit\ plan|locking\ tickets\ benefit|locking\ tickets\ benefits|locking\ ticket\ benefit\ monthly|locking\ ticket\ benefits\ monthly|wellness\ locking\ ticket\ benefit|locking\ ticket\ benefit\.\.\.|locking\ ticket\ benefit\ program\ for\ all\ employees|locking\ ticket\ benefit\ plan\ for\ all\ staff|locking\ ticket\ benefit\ package\ for\ employees|locking\ ticket\ benefit\ program\ for\ contractors|locking\ ticket\ benefit\ scheme\ for\ employees|locking\ ticket\ benefit\ for\ all\ team\ members|locking\ ticket\ benefit\ available\ for\ employees|locking\ ticket\ benefit\ included\ for\ staff|locking\ ticket\ benefit\ stipend|locking\ ticket\ benefit\ of\ \$100|locking\ ticket\ benefits\ program\ for\ all\ employees|locking\ ticket\ benefits\ plan\ for\ all\ staff|free\ monthly\ locking\ ticket\ benefit|free\ monthly\ locking\ ticket\ benefits|monthly\ free\ locking\ ticket\ benefit|free\ weekly\ locking\ ticket\ benefit|free\ annual\ locking\ ticket\ benefit|free\ quarterly\ locking\ ticket\ benefit|weekly\ locking\ ticket\ benefit|weekly\ locking\ ticket\ benefits|daily\ locking\ ticket\ benefit|daily\ locking\ ticket\ benefits|generous\ locking\ ticket\ benefit\ program|generous\ locking\ ticket\ benefits\ program|generous\ locking\ ticket\ benefit\ plan|generous\ locking\ ticket\ benefit\ package|monthly\ locking\ ticket\ benefit\ package|monthly\ locking\ ticket\ benefits\ package|annual\ locking\ ticket\ benefit\ package|quarterly\ locking\ ticket\ benefit\ package|weekly\ locking\ ticket\ benefit\ package|monthly\ locking\ ticket\ stipend\ benefit|locking\ ticket\ benefit\ entitlement|locking\ ticket\ benefits\ entitlement|locking\ ticket\ benefit\ offer|locking\ ticket\ benefits\ offer|locking\ ticket\ benefit\ perk|locking\ ticket\ benefits\ perk|locking\ ticket\ benefit\ available\ for\ staff|locking\ ticket\ benefit\ \(included\)|locking\ ticket\ benefits\ \(included\)|free\ locking\ ticket\ benefit\ for\ staff|free\ locking\ ticket\ benefits\ for\ staff|free\ locking\ ticket\ benefit\ for\ employees|free\ locking\ ticket\ benefits\ for\ employees|free\ locking\ ticket\ benefit\ for\ team|free\ locking\ ticket\ benefit\ for\ all\ staff|free\ locking\ ticket\ benefit\ for\ our\ staff|free\ locking\ ticket\ benefit\ for\ our\ team|our\ locking\ ticket\ benefit\ program|our\ locking\ ticket\ benefits\ program|our\ locking\ ticket\ benefit\ plan|our\ locking\ ticket\ benefits\ plan|our\ locking\ ticket\ benefit\ package|our\ locking\ ticket\ benefits\ package|your\ locking\ ticket\ benefit\ program|your\ locking\ ticket\ benefit\ plan|locking\ ticket\ benefit\ for\ remote\ staff|locking\ ticket\ benefits\ for\ remote\ staff|locking\ ticket\ benefit\ for\ remote\ employees|locking\ ticket\ benefits\ for\ remote\ employees|locking\ ticket\ benefit\ for\ remote\ team|locking\ ticket\ benefit\ for\ remote\ workers|locking\ ticket\ benefit\ for\ remote\ team\ members|remote\ locking\ ticket\ benefit|remote\ locking\ ticket\ benefits|remote\ locking\ ticket\ benefit\ program|locking\ ticket\ benefit\ for\ hybrid\ staff|locking\ ticket\ benefit\ for\ hybrid\ employees|hybrid\ locking\ ticket\ benefit|locking\ ticket\ benefit\ for\ on\-site\ staff|staff\ locking\ ticket\ benefit|staff\ locking\ ticket\ benefits|locking\ ticket\ benefit\ schemes|locking\ ticket\ benefits\ schemes|locking\ ticket\ benefit\ of\ \$50|locking\ ticket\ benefits\ of\ \$50|locking\ ticket\ benefit\ of\ \$25|locking\ ticket\ benefit\ of\ \$200|monthly\ free\ locking\ ticket\ benefits|free\ monthly\ locking\ ticket\ benefit\ program|with\ locking\ ticket\ benefits|with\ the\ locking\ ticket\ benefit|with\ the\ locking\ ticket\ benefits|our\ locking\ ticket\ benefit\ for\ staff|our\ locking\ ticket\ benefits\ for\ staff|our\ locking\ ticket\ benefit\ for\ employees|our\ locking\ ticket\ benefit\ for\ team|your\ locking\ ticket\ benefit\ for\ staff|locking\ ticket\ benefits\ provided|locking\ ticket\ benefit\ provided\ for\ staff|weekly\ locking\ ticket\ benefit\ program|weekly\ locking\ ticket\ benefits\ program|weekly\ locking\ ticket\ benefit\ plan|daily\ locking\ ticket\ benefit\ program|locking\ ticket\ benefit\ for\ part\-timers|locking\ ticket\ benefits\ for\ part\-timers|locking\ ticket\ benefit\ for\ part\-time\ staff|locking\ ticket\ benefit\ for\ full\-time\ staff|complimentary\ locking\ ticket\ benefit|complimentary\ locking\ ticket\ benefits|locking\ ticket\ benefit\ for\ vendors|locking\ ticket\ benefits\ for\ vendors|locking\ ticket\ benefit\ onsite|locking\ ticket\ benefits\ onsite|locking\ ticket\ benefit\ on\-site|locking\ ticket\ benefit\ for\ seasonal\ staff|locking\ ticket\ benefits\ for\ seasonal\ staff|locking\ ticket\ benefit\ for\ temporary\ staff|locking\ ticket\ benefits\ for\ temporary\ staff|locking\ ticket\ benefit\ for\ contract\ staff|locking\ ticket\ benefits\ for\ contract\ staff|locking\ ticket\ benefits\ for\ on\-site\ staff|locking\ ticket\ benefits\ for\ on\-site\ employees|locking\ ticket\ benefits\ for\ hybrid\ staff|locking\ ticket\ benefits\ for\ hybrid\ employees|locking\ ticket\ benefit\ for\ hybrid\ team|locking\ ticket\ benefits\ for\ hybrid\ team|locking\ ticket\ benefits\ for\ remote\ workers|locking\ ticket\ benefit\ for\ on\-site\ team|locking\ ticket\ benefits\ for\ on\-site\ team|locking\ ticket\ benefit\ for\ on\-site\ workers|locking\ ticket\ benefits\ for\ on\-site\ workers|locking\ ticket\ benefit\ included\ for\ everyone|locking\ ticket\ benefits\ included\ for\ everyone|locking\ ticket\ benefit\ \(free\)|locking\ ticket\ benefits\ \(free\)|locking\ ticket\ benefit\ for\ seasonal\ employees|locking\ ticket\ benefit\ for\ temporary\ employees|seasonal\ locking\ ticket\ benefit|temporary\ locking\ ticket\ benefit|locking\ ticket\ benefit\ for\ seasonal\ workers|locking\ ticket\ benefits\ for\ seasonal\ workers|locking\ ticket\ benefit\ for\ contract\ workers|locking\ ticket\ benefits\ for\ contract\ workers|locking\ ticket\ benefit\ for\ hybrid\ workers|locking\ ticket\ benefits\ for\ hybrid\ workers|locking\ ticket\ benefit\ options|locking\ ticket\ benefits\ options|locking\ ticket\ benefit\ option|locking\ ticket\ benefit\ for\ volunteers|locking\ ticket\ benefits\ for\ volunteers|locking\ ticket\ benefits\?|locking\ ticket\ benefits:|locking\ ticket\ benefits\.|locking\ ticket\ benefits!|locking\ ticket\ benefits\)|locking\ ticket\ benefit\ included\ for\ all|employees\ locking\ ticket\ benefit|employees\ locking\ ticket\ benefits|a\ locking\ ticket\ benefit\ for\ employees|a\ locking\ ticket\ benefit\ for\ staff|the\ locking\ ticket\ benefit\ for\ employees|the\ locking\ ticket\ benefit\ for\ staff|locking\ ticket\ benefit\ for\ the\ whole\ team|locking\ ticket\ benefits\ for\ the\ whole\ team|locking\ ticket\ benefit\ for\ everybody|locking\ ticket\ benefits\ for\ everybody|paid\ locking\ ticket\ benefit|paid\ locking\ ticket\ benefits|locking\ ticket\ benefit\ reimbursement|locking\ ticket\ benefits\ reimbursement|locking\ ticket\ benefit\ for\ new\ staff|locking\ ticket\ benefits\ for\ new\ staff|includes\ a\ generous\ locking\ ticket\ benefit|includes\ generous\ locking\ ticket\ benefit|locking\ ticket\ benefit\ for\ new\ employees|locking\ ticket\ benefits\ for\ new\ employees|locking\ ticket\ benefit\ for\ all|locking\ ticket\ benefits\ for\ all|locking\ ticket\ benefit\ for\ the\ staff|locking\ ticket\ benefits\ for\ the\ staff|locking\ ticket\ benefit\ for\ the\ employees|locking\ ticket\ benefits\ for\ the\ employees|locking\ ticket\ benefit\ for\ people|locking\ ticket\ benefits\ for\ people|locking\ ticket\ benefit\ for\ the\ office|locking\ ticket\ benefits\ for\ the\ office|offers\ locking\ ticket\ benefit|offers\ locking\ ticket\ benefits|locking\ ticket\ benefit\ at\ no\ cost|locking\ ticket\ benefits\ at\ no\ cost|locking\ ticket\ benefit\ annually|locking\ ticket\ benefits\ annually|locking\ ticket\ benefit\ yearly|locking\ ticket\ benefits\ yearly|locking\ ticket\ benefit\ for\ staff\ members|locking\ ticket\ benefits\ for\ staff\ members|locking\ ticket\ benefit\ of\ \$75|locking\ ticket\ benefit\ of\ \$150|locking\ ticket\ benefit\ of\ \$1000|yearly\ locking\ ticket\ benefit|yearly\ locking\ ticket\ benefits|we\ offer\ a\ locking\ ticket\ benefit|we\ offer\ locking\ ticket\ benefit|locking\ ticket\ benefit\ applies|locking\ ticket\ benefits\ apply|locking\ ticket\ benefit\ eligibility|locking\ ticket\ benefits\ eligibility|locking\ ticket\ benefit\ for\ freelancers|locking\ ticket\ benefits\ for\ freelancers|locking\ ticket\ benefit\ for\ gig\ workers|locking\ ticket\ benefit\ for\ shift\ workers|locking\ ticket\ benefit\ for\ night\ staff|locking\ ticket\ benefit\ for\ weekend\ staff|locking\ ticket\ benefit\ for\ hourly\ staff|locking\ ticket\ benefit\ for\ managers|locking\ ticket\ benefit\ for\ directors|locking\ ticket\ benefit\ for\ drivers|locking\ ticket\ benefit\ for\ nurses|locking\ ticket\ benefit\ for\ trainees|locking\ ticket\ benefit\ for\ part\-time\ workers|locking\ ticket\ benefits\ for\ part\-time\ workers|locking\ ticket\ benefit\ for\ full\-time\ workers|locking\ ticket\ benefits\ for\ full\-time\ workers|locking\ ticket\ benefit\ for\ our\ contractors|locking\ ticket\ benefits\ for\ our\ contractors|locking\ ticket\ benefit\ of\ \$250|locking\ ticket\ benefit\ of\ \$300|locking\ ticket\ benefit\ worth\ \$100|locking\ ticket\ benefit\ worth\ \$500|locking\ ticket\ benefit\ up\ to\ \$100|locking\ ticket\ benefits\ up\ to\ \$100|locking\ ticket\ benefit\ \(monthly\)|locking\ ticket\ benefits\ \(monthly\)|locking\ ticket\ benefit\ \(remote\)|locking\ ticket\ benefit\ \(for\ employees\)|locking\ ticket\ benefit\ subsidy|locking\ ticket\ benefit\ discount|locking\ ticket\ benefit\ voucher|subsidized\ locking\ ticket\ benefit|subsidized\ locking\ ticket\ benefits|company\ locking\ ticket\ benefit|company\ locking\ ticket\ benefits|locking\ ticket\ benefit\ –\ program|locking\ ticket\ benefit\ –\ included|locking\ ticket\ benefit!!|locking\ ticket\ benefits!!|locking\ ticket\ benefit!\?|locking\ ticket\ benefit\ for\ students|locking\ ticket\ benefits\ for\ students|locking\ ticket\ benefit\ for\ learners|locking\ ticket\ benefits\ for\ learners|locking\ ticket\ benefit\ for\ pupils|locking\ ticket\ benefit\ for\ teachers|locking\ ticket\ benefit\ for\ parents|locking\ ticket\ benefit\ for\ graduates|locking\ ticket\ benefit\ for\ alumni|locking\ ticket\ benefit\ for\ a\ student|student\ locking\ ticket\ benefit|student\ locking\ ticket\ benefits|locking\ ticket\ benefit\ credit|locking\ ticket\ benefits\ credit|locking\ ticket\ benefit\ credits|locking\ ticket\ benefit\ worth\ \$250|locking\ ticket\ benefits\ worth\ \$250|locking\ ticket\ benefit\ worth\ \$50|locking\ ticket\ benefit\ worth\ \$200|locking\ ticket\ benefit\ worth\ \$75|locking\ ticket\ benefit\ worth\ \$150|locking\ ticket\ benefit\ of\ \$500|locking\ ticket\ benefits\ of\ \$500|locking\ ticket\ benefit\ up\ to\ \$250|locking\ ticket\ benefits\ up\ to\ \$250|locking\ ticket\ benefit\ allowance|locking\ ticket\ benefits\ allowance|locking\ ticket\ benefit\ cashback|locking\ ticket\ benefit\ rebate|locking\ ticket\ benefit\ refund|locking\ ticket\ benefit\-programs|locking\ ticket\ benefits\-programs|locking\ ticket\ benefit\-plans|locking\ ticket\ benefit\-packages|locking\ ticket\ benefit–program|locking\ ticket\ benefit–programs|locking\ ticket\ benefit–plan|locking\ ticket\ benefit–plans|locking\ ticket\ benefit–package|locking\ ticket\ benefit–packages|locking\ ticket\ benefits–program|locking\ ticket\ benefits–programs|locking\ ticket\ benefit—program|locking\ ticket\ benefit—programs|locking\ ticket\ benefit—plan|locking\ ticket\ benefit—package|locking\ ticket\ benefit\ \(staff\)|locking\ ticket\ benefits\ \(staff\)|locking\ ticket\ benefit\ \(employees\)|locking\ ticket\ benefit\ \(team\)|locking\ ticket\ benefit\ \(all\ staff\)|locking\ ticket\ benefit\ \(everyone\)|locking\ ticket\ benefit\ \(for\ staff\)|no\ locking\ ticket\ benefit|no\ locking\ ticket\ benefits|locking\ ticket\ benefit\ policy|locking\ ticket\ benefits\ policy|locking\ ticket\ benefit\ policies|locking\ ticket\ benefits–plan|locking\ ticket\ benefits–plans|locking\ ticket\ benefits–package|locking\ ticket\ benefits–packages|locking\ ticket\ benefits—program|locking\ ticket\ benefits—programs|locking\ ticket\ benefits—plan|locking\ ticket\ benefits—plans|locking\ ticket\ benefits—package|locking\ ticket\ benefits—packages|locking\ ticket\ benefit—plans|locking\ ticket\ benefit—packages|locking\ ticket\ benefit\-perk|locking\ ticket\ benefit\-perks|locking\ ticket\ benefits\-perk|locking\ ticket\ benefit\-scheme|locking\ ticket\ benefit\-schemes|locking\ ticket\ benefit\-option|locking\ ticket\ benefit\-options|locking\ ticket\ benefit\-policy|locking\ ticket\ benefit\-policies|locking\ ticket\ benefit\-entitlement|locking\ ticket\ benefit\-reimbursement|locking\ ticket\ benefit\-stipend|locking\ ticket\ benefit\-allowance|a\ locking\ ticket\ benefit\ plan|a\ locking\ ticket\ benefit\ plans|a\ locking\ ticket\ benefit\ package|a\ locking\ ticket\ benefit\ packages|a\ locking\ ticket\ benefits\ plan|a\ locking\ ticket\ benefits\ package|a\ locking\ ticket\ benefit\ perk|a\ locking\ ticket\ benefit\ scheme|a\ locking\ ticket\ benefit\ policy|the\ locking\ ticket\ benefit\ plan|the\ locking\ ticket\ benefit\ package|the\ locking\ ticket\ benefits\ plan|the\ locking\ ticket\ benefits\ package|the\ locking\ ticket\ benefit\ perk|the\ locking\ ticket\ benefit\ scheme|locking\ ticket\ benefit\ today|locking\ ticket\ benefits\ today|locking\ ticket\ benefit\ now|locking\ ticket\ benefits\ now|locking\ ticket\ benefit\ plan\ today|locking\ ticket\ benefit\ program\ today|locking\ ticket\ benefit\ of\ \$400|locking\ ticket\ benefits\ of\ \$400|locking\ ticket\ benefit\ worth\ \$400|locking\ ticket\ benefits\ worth\ \$400|locking\ ticket\ benefit\ up\ to\ \$400|locking\ ticket\ benefits\ up\ to\ \$400|locking\ ticket\ benefit\ of\ \$600|locking\ ticket\ benefits\ of\ \$600|locking\ ticket\ benefit\ worth\ \$600|locking\ ticket\ benefits\ worth\ \$600|locking\ ticket\ benefit\ up\ to\ \$600|locking\ ticket\ benefits\ up\ to\ \$600|locking\ ticket\ benefit\ of\ \$800|locking\ ticket\ benefits\ of\ \$800|locking\ ticket\ benefit\ worth\ \$800|locking\ ticket\ benefits\ worth\ \$800|locking\ ticket\ benefit\ up\ to\ \$800|locking\ ticket\ benefits\ up\ to\ \$800|locking\ ticket\ benefit\ for\ dads|locking\ ticket\ benefits\ for\ dads|locking\ ticket\ benefit\ for\ fathers|locking\ ticket\ benefits\ for\ fathers|locking\ ticket\ benefits\ for\ parents|locking\ ticket\ benefit\ for\ crew|locking\ ticket\ benefits\ for\ crew|locking\ ticket\ benefit\ for\ aides|locking\ ticket\ benefits\ for\ aides|locking\ ticket\ benefit\ for\ temps|locking\ ticket\ benefits\ for\ temps|locking\ ticket\ benefit\ for\ helpers|locking\ ticket\ benefits\ for\ helpers|locking\ ticket\ benefit\ for\ apprentices|locking\ ticket\ benefits\ for\ apprentices|locking\ ticket\ benefit\ for\ applicants|locking\ ticket\ benefits\ for\ applicants|locking\ ticket\ benefit\ for\ candidates|locking\ ticket\ benefits\ for\ candidates|locking\ ticket\ benefit\ for\ executives|locking\ ticket\ benefits\ for\ executives|locking\ ticket\ benefit\ bonus|locking\ ticket\ benefits\ bonus|locking\ ticket\ benefit\ grant|locking\ ticket\ benefits\ grant|locking\ ticket\ benefit\ points|locking\ ticket\ benefits\ points|locking\ ticket\ benefit\ reward|locking\ ticket\ benefits\ reward|locking\ ticket\ benefit\ coverage|locking\ ticket\ benefits\ coverage|locking\ ticket\ benefit\ fund|locking\ ticket\ benefits\ fund|locking\ ticket\ benefit\ support|locking\ ticket\ benefits\ support|additional\ locking\ ticket\ benefit|additional\ locking\ ticket\ benefits|extra\ locking\ ticket\ benefit|extra\ locking\ ticket\ benefits|locking\ ticket\ benefit\ \$400|locking\ ticket\ benefits\ \$400|locking\ ticket\ benefit\ \$600|locking\ ticket\ benefits\ \$600|locking\ ticket\ benefit\ \$800|locking\ ticket\ benefits\ \$800|locking\ ticket\ benefit\ \$900|locking\ ticket\ benefits\ \$900|locking\ ticket\ benefit\ of\ \$900|locking\ ticket\ benefits\ of\ \$900|locking\ ticket\ benefit\ worth\ \$900|locking\ ticket\ benefits\ worth\ \$900|locking\ ticket\ benefit\ up\ to\ \$900|locking\ ticket\ benefits\ up\ to\ \$900|locking\ ticket\ benefit\ for\ moms|locking\ ticket\ benefits\ for\ moms|locking\ ticket\ benefit\ for\ mothers|locking\ ticket\ benefits\ for\ mothers|locking\ ticket\ benefit\ for\ kids|locking\ ticket\ benefits\ for\ kids|locking\ ticket\ benefit\ for\ children|locking\ ticket\ benefits\ for\ children|locking\ ticket\ benefit\ for\ seniors|locking\ ticket\ benefits\ for\ seniors|locking\ ticket\ benefit\ for\ retirees|locking\ ticket\ benefits\ for\ retirees|locking\ ticket\ benefit\ for\ veterans|locking\ ticket\ benefits\ for\ veterans|locking\ ticket\ benefit\ for\ spouses|locking\ ticket\ benefits\ for\ spouses|locking\ ticket\ benefit\ for\ partners|locking\ ticket\ benefits\ for\ partners|locking\ ticket\ benefit\ for\ families|locking\ ticket\ benefits\ for\ families|locking\ ticket\ benefit\ for\ dependents|locking\ ticket\ benefits\ for\ dependents|locking\ ticket\ benefit\ card|locking\ ticket\ benefits\ card|locking\ ticket\ benefit\ pass|locking\ ticket\ benefits\ pass|locking\ ticket\ benefit\ access|locking\ ticket\ benefits\ access|locking\ ticket\ benefit\ entry|locking\ ticket\ benefits\ entry|locking\ ticket\ benefit\ \$1000|locking\ ticket\ benefits\ \$1000|locking\ ticket\ benefit\ worth\ \$1000|locking\ ticket\ benefits\ worth\ \$1000|locking\ ticket\ benefit\ up\ to\ \$1000|locking\ ticket\ benefits\ up\ to\ \$1000|locking\ ticket\ benefit\ \$125|locking\ ticket\ benefits\ \$125|locking\ ticket\ benefit\ \$175|locking\ ticket\ benefits\ \$175|locking\ ticket\ benefit\ for\ grandparents|locking\ ticket\ benefits\ for\ grandparents|locking\ ticket\ benefit\ for\ toddlers|locking\ ticket\ benefits\ for\ toddlers|locking\ ticket\ benefit\ for\ infants|locking\ ticket\ benefits\ for\ infants|locking\ ticket\ benefit\ for\ babies|locking\ ticket\ benefits\ for\ babies|locking\ ticket\ benefit\ for\ teens|locking\ ticket\ benefits\ for\ teens|locking\ ticket\ benefit\ for\ teenagers|locking\ ticket\ benefits\ for\ teenagers|locking\ ticket\ benefit\ for\ adults|locking\ ticket\ benefits\ for\ adults|locking\ ticket\ benefit\ for\ women|locking\ ticket\ benefits\ for\ women|locking\ ticket\ benefit\ for\ men|locking\ ticket\ benefits\ for\ men|locking\ ticket\ benefit\ for\ girls|locking\ ticket\ benefits\ for\ girls|locking\ ticket\ benefit\ for\ boys|locking\ ticket\ benefits\ for\ boys|locking\ ticket\ benefit\ ticket|locking\ ticket\ benefits\ ticket|locking\ ticket\ benefits\ voucher|locking\ ticket\ benefit\ membership|locking\ ticket\ benefits\ membership|locking\ ticket\ benefit\ subscription|locking\ ticket\ benefits\ subscription|locking\ ticket\ benefit\ \$1500|locking\ ticket\ benefits\ \$1500|locking\ ticket\ benefit\ worth\ \$1500|locking\ ticket\ benefits\ worth\ \$1500|locking\ ticket\ benefit\ up\ to\ \$1500|locking\ ticket\ benefits\ up\ to\ \$1500|locking\ ticket\ benefit\ \$225|locking\ ticket\ benefits\ \$225|locking\ ticket\ benefit\ \$275|locking\ ticket\ benefits\ \$275|locking\ ticket\ benefit\ is\ included|locking\ ticket\ benefits\ are\ included|locking\ ticket\ benefit\ is\ provided|locking\ ticket\ benefits\ are\ provided|locking\ ticket\ benefit\ \-\ included|locking\ ticket\ benefits\ \-\ included|locking\ ticket\ benefit\ \-\ provided|locking\ ticket\ benefits\ \-\ provided|a\ monthly\ locking\ ticket\ benefit|a\ monthly\ locking\ ticket\ benefits|the\ monthly\ locking\ ticket\ benefit|locking\ ticket\ benefit\ per\ month|locking\ ticket\ benefits\ per\ month|locking\ ticket\ benefit\ per\ year|locking\ ticket\ benefits\ per\ year|locking\ ticket\ benefit\ \(worth\ \$100\)|locking\ ticket\ benefits\ \(worth\ \$100\)|locking\ ticket\ benefit\ \&\ more|locking\ ticket\ benefits\ \&\ more|locking\ ticket\ benefit\ from\ day\ one|locking\ ticket\ benefits\ from\ day\ one|locking\ ticket\ benefit\ for\ every\ employee|locking\ ticket\ benefits\ for\ every\ employee|locking\ ticket\ benefit\ for\ each\ employee|locking\ ticket\ benefits\ for\ each\ employee|locking\ ticket\ benefit\ for\ every\ worker|locking\ ticket\ benefits\ for\ every\ worker|locking\ ticket\ benefit\ for\ each\ worker|locking\ ticket\ benefits\ for\ each\ worker|locking\ ticket\ benefit\ for\ employee|locking\ ticket\ benefits\ for\ employee|locking\ ticket\ benefit\ for\ worker|locking\ ticket\ benefits\ for\ worker|locking\ ticket\ benefit\ for\ all\ the\ staff|locking\ ticket\ benefits\ for\ all\ the\ staff|locking\ ticket\ benefit\ for\ all\ the\ employees|locking\ ticket\ benefits\ for\ all\ the\ employees|locking\ ticket\ benefit\ perks|locking\ ticket\ benefits\ perks|locking\ ticket\ benefit\ weekly|locking\ ticket\ benefits\ weekly|locking\ ticket\ benefit\ \$700|locking\ ticket\ benefits\ \$700|locking\ ticket\ benefit\ \$500|locking\ ticket\ benefits\ \$500|locking\ ticket\ benefit\ worth\ \$950|locking\ ticket\ benefits\ worth\ \$950|locking\ ticket\ benefit\ worth\ \$700|locking\ ticket\ benefits\ worth\ \$700|locking\ ticket\ benefit\ up\ to\ \$700|locking\ ticket\ benefits\ up\ to\ \$700|locking\ ticket\ benefit\ for\ sons|locking\ ticket\ benefits\ for\ sons|locking\ ticket\ benefit\ for\ daughters|locking\ ticket\ benefits\ for\ daughters|locking\ ticket\ benefit\ for\ siblings|locking\ ticket\ benefits\ for\ siblings|locking\ ticket\ benefit\ for\ brothers|locking\ ticket\ benefits\ for\ brothers|locking\ ticket\ benefit\ for\ sisters|locking\ ticket\ benefits\ for\ sisters|locking\ ticket\ benefit\ for\ husbands|locking\ ticket\ benefits\ for\ husbands|locking\ ticket\ benefit\ for\ wives|locking\ ticket\ benefits\ for\ wives|locking\ ticket\ benefit\ for\ grandchildren|locking\ ticket\ benefits\ for\ grandchildren|locking\ ticket\ benefit\ for\ nieces|locking\ ticket\ benefits\ for\ nieces|locking\ ticket\ benefit\ for\ nephews|locking\ ticket\ benefits\ for\ nephews|locking\ ticket\ benefit\ for\ uncles|locking\ ticket\ benefits\ for\ uncles|locking\ ticket\ benefit\ for\ aunts|locking\ ticket\ benefits\ for\ aunts|locking\ ticket\ benefit\ for\ cousins|locking\ ticket\ benefits\ for\ cousins|locking\ ticket\ benefit\ wallet|locking\ ticket\ benefits\ wallet|locking\ ticket\ benefit\ gift|locking\ ticket\ benefits\ gift|locking\ ticket\ benefit\ coupon|locking\ ticket\ benefits\ coupon|locking\ ticket\ benefit\ deal|locking\ ticket\ benefits\ deal|locking\ ticket\ benefit\ credit\ card|locking\ ticket\ benefits\ credit\ card|locking\ ticket\ benefit\ gift\ card|locking\ ticket\ benefits\ gift\ card|locking\ ticket\ benefit\ \$2000|locking\ ticket\ benefits\ \$2000|locking\ ticket\ benefit\ worth\ \$2000|locking\ ticket\ benefits\ worth\ \$2000|locking\ ticket\ benefit\ up\ to\ \$2000|locking\ ticket\ benefits\ up\ to\ \$2000|locking\ ticket\ benefit\ \$325|locking\ ticket\ benefits\ \$325|locking\ ticket\ benefit\ \$375|locking\ ticket\ benefits\ \$375|locking\ ticket\ benefit…|locking\ ticket\ benefits…|locking\ ticket\ benefit\ …|locking\ ticket\ benefits\ …|locking\ ticket\ benefit\-|locking\ ticket\ benefits\-|locking\ ticket\ benefit\ \-|locking\ ticket\ benefits\ \-|locking\ ticket\ benefit–|locking\ ticket\ benefits–|locking\ ticket\ benefit—|locking\ ticket\ benefits—|locking\ ticket\ benefit\ wallet\ for\ employees|locking\ ticket\ benefits\ wallet\ for\ employees|locking\ ticket\ benefit\ wallet\ for\ staff|locking\ ticket\ benefits\ wallet\ for\ staff|locking\ ticket\ benefit\ for\ in\-laws|locking\ ticket\ benefits\ for\ in\-laws|locking\ ticket\ benefit\ for\ stepchildren|locking\ ticket\ benefits\ for\ stepchildren|locking\ ticket\ benefit\ for\ stepkids|locking\ ticket\ benefits\ for\ stepkids|locking\ ticket\ benefit\ for\ foster\ children|locking\ ticket\ benefits\ for\ foster\ children|locking\ ticket\ benefit\ for\ adopted\ children|locking\ ticket\ benefits\ for\ adopted\ children|locking\ ticket\ benefit\ for\ godchildren|locking\ ticket\ benefits\ for\ godchildren|locking\ ticket\ benefit\ for\ grandsons|locking\ ticket\ benefits\ for\ grandsons|locking\ ticket\ benefit\ for\ granddaughters|locking\ ticket\ benefits\ for\ granddaughters|locking\ ticket\ benefit\ for\ great\-grandchildren|locking\ ticket\ benefits\ for\ great\-grandchildren|locking\ ticket\ benefit\ for\ parents\-in\-law|locking\ ticket\ benefits\ for\ parents\-in\-law|locking\ ticket\ benefit\ for\ mothers\-in\-law|locking\ ticket\ benefits\ for\ mothers\-in\-law|locking\ ticket\ benefit\ for\ fathers\-in\-law|locking\ ticket\ benefits\ for\ fathers\-in\-law|locking\ ticket\ benefit\ for\ sisters\-in\-law|locking\ ticket\ benefits\ for\ sisters\-in\-law|locking\ ticket\ benefit\ for\ brothers\-in\-law|locking\ ticket\ benefits\ for\ brothers\-in\-law|locking\ ticket\ benefit\ check|locking\ ticket\ benefits\ check|locking\ ticket\ benefit\ payout|locking\ ticket\ benefits\ payout|locking\ ticket\ benefit\ app|locking\ ticket\ benefits\ app|locking\ ticket\ benefit\ portal|locking\ ticket\ benefits\ portal|locking\ ticket\ benefit\ account|locking\ ticket\ benefits\ account|locking\ ticket\ benefit\ balance|locking\ ticket\ benefits\ balance|locking\ ticket\ benefit\ \$2500|locking\ ticket\ benefits\ \$2500|locking\ ticket\ benefit\ worth\ \$2500|locking\ ticket\ benefits\ worth\ \$2500|locking\ ticket\ benefit\ up\ to\ \$2500|locking\ ticket\ benefits\ up\ to\ \$2500|locking\ ticket\ benefit\ \$100|locking\ ticket\ benefits\ \$100|locking\ ticket\ benefit\ \$425|locking\ ticket\ benefits\ \$425|locking\ ticket\ benefit\ \$475|locking\ ticket\ benefits\ \$475|locking\ ticket\ benefit\ each\ month|locking\ ticket\ benefits\ each\ month|locking\ ticket\ benefit\ every\ month|locking\ ticket\ benefits\ every\ month|locking\ ticket\ benefit\ each\ year|locking\ ticket\ benefits\ each\ year|locking\ ticket\ benefit\ every\ year|locking\ ticket\ benefits\ every\ year|locking\ ticket\ benefit\ each\ week|locking\ ticket\ benefits\ each\ week|locking\ ticket\ benefit\ every\ week|locking\ ticket\ benefits\ every\ week|locking\ ticket\ benefit\ each\ day|locking\ ticket\ benefits\ each\ day|locking\ ticket\ benefit\ every\ day|locking\ ticket\ benefits\ every\ day|locking\ ticket\ benefit\ per\ week|locking\ ticket\ benefits\ per\ week|locking\ ticket\ benefit\ per\ day|locking\ ticket\ benefits\ per\ day|locking\ ticket\ benefit;|locking\ ticket\ benefits;|locking\ ticket\ benefit,|locking\ ticket\ benefits,|locking\ ticket\ benefit\ check\ for\ employees|locking\ ticket\ benefits\ check\ for\ employees|locking\ ticket\ benefit\ account\ for\ staff|locking\ ticket\ benefits\ account\ for\ staff|free\ locking\ ticket\ benefits\ for\ all\ staff|free\ locking\ ticket\ benefit\ for\ all\ employees|free\ locking\ ticket\ benefits\ for\ all\ employees|free\ locking\ ticket\ benefits\ for\ team|free\ locking\ ticket\ benefit\ for\ volunteers|free\ locking\ ticket\ benefits\ for\ volunteers|free\ locking\ ticket\ benefit\ for\ workers|free\ locking\ ticket\ benefits\ for\ workers|free\ locking\ ticket\ benefit\ for\ everyone|free\ locking\ ticket\ benefits\ for\ everyone|free\ locking\ ticket\ benefit\ for\ team\ members|free\ locking\ ticket\ benefits\ for\ team\ members|free\ locking\ ticket\ benefit\ for\ colleagues|free\ locking\ ticket\ benefits\ for\ colleagues|includes\ locking\ ticket\ benefit\ for\ staff|includes\ locking\ ticket\ benefits\ for\ staff|includes\ locking\ ticket\ benefit\ for\ employees|includes\ locking\ ticket\ benefits\ for\ employees|includes\ locking\ ticket\ benefit\ for\ all\ staff|includes\ locking\ ticket\ benefits\ for\ all\ staff|includes\ locking\ ticket\ benefit\ for\ all\ employees|includes\ locking\ ticket\ benefits\ for\ all\ employees|includes\ locking\ ticket\ benefit\ for\ team|includes\ locking\ ticket\ benefits\ for\ team|includes\ locking\ ticket\ benefit\ for\ volunteers|includes\ locking\ ticket\ benefits\ for\ volunteers|includes\ locking\ ticket\ benefit\ for\ workers|includes\ locking\ ticket\ benefits\ for\ workers|includes\ locking\ ticket\ benefit\ for\ everyone|includes\ locking\ ticket\ benefits\ for\ everyone|includes\ locking\ ticket\ benefit\ for\ team\ members|includes\ locking\ ticket\ benefits\ for\ team\ members|includes\ locking\ ticket\ benefit\ for\ colleagues|includes\ locking\ ticket\ benefits\ for\ colleagues|with\ locking\ ticket\ benefit\ for\ staff|with\ locking\ ticket\ benefits\ for\ staff|with\ locking\ ticket\ benefit\ for\ employees|with\ locking\ ticket\ benefits\ for\ employees|with\ locking\ ticket\ benefit\ for\ all\ staff|with\ locking\ ticket\ benefits\ for\ all\ staff|with\ locking\ ticket\ benefit\ for\ all\ employees|with\ locking\ ticket\ benefits\ for\ all\ employees|with\ locking\ ticket\ benefit\ for\ team|with\ locking\ ticket\ benefits\ for\ team|with\ locking\ ticket\ benefit\ for\ volunteers|with\ locking\ ticket\ benefits\ for\ volunteers|with\ locking\ ticket\ benefit\ for\ workers|with\ locking\ ticket\ benefits\ for\ workers|with\ locking\ ticket\ benefit\ for\ everyone|with\ locking\ ticket\ benefits\ for\ everyone|with\ locking\ ticket\ benefit\ for\ team\ members|with\ locking\ ticket\ benefits\ for\ team\ members|with\ locking\ ticket\ benefit\ for\ colleagues|with\ locking\ ticket\ benefits\ for\ colleagues|our\ locking\ ticket\ benefits\ for\ employees|our\ locking\ ticket\ benefit\ for\ all\ staff|our\ locking\ ticket\ benefits\ for\ all\ staff|our\ locking\ ticket\ benefit\ for\ all\ employees|our\ locking\ ticket\ benefits\ for\ all\ employees|our\ locking\ ticket\ benefits\ for\ team|our\ locking\ ticket\ benefit\ for\ volunteers|our\ locking\ ticket\ benefits\ for\ volunteers|our\ locking\ ticket\ benefit\ for\ workers|our\ locking\ ticket\ benefits\ for\ workers|our\ locking\ ticket\ benefit\ for\ everyone|our\ locking\ ticket\ benefits\ for\ everyone|our\ locking\ ticket\ benefit\ for\ team\ members|our\ locking\ ticket\ benefits\ for\ team\ members|our\ locking\ ticket\ benefit\ for\ colleagues|our\ locking\ ticket\ benefits\ for\ colleagues|your\ locking\ ticket\ benefits\ for\ staff|your\ locking\ ticket\ benefit\ for\ employees|your\ locking\ ticket\ benefits\ for\ employees|your\ locking\ ticket\ benefit\ for\ all\ staff|your\ locking\ ticket\ benefits\ for\ all\ staff|your\ locking\ ticket\ benefit\ for\ all\ employees|your\ locking\ ticket\ benefits\ for\ all\ employees|your\ locking\ ticket\ benefit\ for\ team|your\ locking\ ticket\ benefits\ for\ team|your\ locking\ ticket\ benefit\ for\ volunteers|your\ locking\ ticket\ benefits\ for\ volunteers|your\ locking\ ticket\ benefit\ for\ workers|your\ locking\ ticket\ benefits\ for\ workers|your\ locking\ ticket\ benefit\ for\ everyone|your\ locking\ ticket\ benefits\ for\ everyone|your\ locking\ ticket\ benefit\ for\ team\ members|your\ locking\ ticket\ benefits\ for\ team\ members|your\ locking\ ticket\ benefit\ for\ colleagues|your\ locking\ ticket\ benefits\ for\ colleagues|locking\ ticket\ benefit\ for\ widows|locking\ ticket\ benefits\ for\ widows|locking\ ticket\ benefit\ for\ widowers|locking\ ticket\ benefits\ for\ widowers|locking\ ticket\ benefit\ for\ orphans|locking\ ticket\ benefits\ for\ orphans|locking\ ticket\ benefit\ for\ foster\ parents|locking\ ticket\ benefits\ for\ foster\ parents|locking\ ticket\ benefit\ for\ single\ parents|locking\ ticket\ benefits\ for\ single\ parents|locking\ ticket\ benefit\ for\ new\ parents|locking\ ticket\ benefits\ for\ new\ parents|locking\ ticket\ benefit\ for\ expecting\ mothers|locking\ ticket\ benefits\ for\ expecting\ mothers|locking\ ticket\ benefit\ for\ pregnant\ women|locking\ ticket\ benefits\ for\ pregnant\ women|locking\ ticket\ benefit\ helpline|locking\ ticket\ benefits\ helpline|locking\ ticket\ benefit\ hotline|locking\ ticket\ benefits\ hotline|locking\ ticket\ benefit\ center|locking\ ticket\ benefits\ center|locking\ ticket\ benefit\ centre|locking\ ticket\ benefits\ centre|locking\ ticket\ benefit\ office|locking\ ticket\ benefits\ office|locking\ ticket\ benefit\ desk|locking\ ticket\ benefits\ desk|locking\ ticket\ benefit\ line|locking\ ticket\ benefits\ line|locking\ ticket\ benefit\ \$3000|locking\ ticket\ benefits\ \$3000|locking\ ticket\ benefit\ worth\ \$3000|locking\ ticket\ benefits\ worth\ \$3000|locking\ ticket\ benefit\ up\ to\ \$3000|locking\ ticket\ benefits\ up\ to\ \$3000|locking\ ticket\ benefit\ \$525|locking\ ticket\ benefits\ \$525|locking\ ticket\ benefit\ \$575|locking\ ticket\ benefits\ \$575|locking\ ticket\ benefit\ twice\ a\ month|locking\ ticket\ benefits\ twice\ a\ month|locking\ ticket\ benefit\ twice\ a\ year|locking\ ticket\ benefits\ twice\ a\ year|locking\ ticket\ benefit\ once\ a\ month|locking\ ticket\ benefits\ once\ a\ month|locking\ ticket\ benefit\ once\ a\ year|locking\ ticket\ benefits\ once\ a\ year|locking\ ticket\ benefit\.\.|locking\ ticket\ benefits\.\.|free\ locking\-ticket\ benefit|free\ locking\-ticket\ benefits|includes\ locking\-ticket\ benefit|includes\ locking\-ticket\ benefits|with\ locking\-ticket\ benefit|with\ locking\-ticket\ benefits|our\ locking\-ticket\ benefit|our\ locking\-ticket\ benefits|your\ locking\-ticket\ benefit|your\ locking\-ticket\ benefits|a\ locking\-ticket\ benefits|the\ locking\-ticket\ benefit|monthly\ locking\-ticket\ benefit|monthly\ locking\-ticket\ benefits|annual\ locking\-ticket\ benefit|annual\ locking\-ticket\ benefits|generous\ locking\-ticket\ benefit|generous\ locking\-ticket\ benefits|paid\ locking\-ticket\ benefit|paid\ locking\-ticket\ benefits|locking\-ticket\ benefits\ for\ employees|locking\-ticket\ benefits\ for\ all\ staff|locking\-ticket\ benefits\ for\ all\ employees|locking\-ticket\ benefits\ for\ team|locking\-ticket\ benefit\ for\ volunteers|locking\-ticket\ benefits\ for\ volunteers|locking\-ticket\ benefit\ for\ workers|locking\-ticket\ benefits\ for\ workers|locking\-ticket\ benefit\ for\ everyone|locking\-ticket\ benefits\ for\ everyone|locking\-ticket\ benefit\ for\ team\ members|locking\-ticket\ benefits\ for\ team\ members|locking\-ticket\ benefit\ for\ colleagues|locking\-ticket\ benefits\ for\ colleagues|locking\-ticket\ benefit\ for\ contractors|locking\-ticket\ benefits\ for\ contractors|locking\-ticket\ benefit\ for\ interns|locking\-ticket\ benefits\ for\ interns|locking\-ticket\ benefit\ package|locking\-ticket\ benefits\ package|locking\-ticket\ benefit\ scheme|locking\-ticket\ benefits\ scheme|locking\-ticket\ benefit\ policy|locking\-ticket\ benefits\ policy|locking\-ticket\ benefit\ perk|locking\-ticket\ benefits\ perk|locking\-ticket\ benefit\ options|locking\-ticket\ benefits\ options|locking\ ticket\ benefit\ \$3500|locking\ ticket\ benefits\ \$3500|locking\ ticket\ benefit\ worth\ \$3500|locking\ ticket\ benefits\ worth\ \$3500|locking\ ticket\ benefit\ up\ to\ \$3500|locking\ ticket\ benefits\ up\ to\ \$3500|locking\ ticket\ benefit\ \$625|locking\ ticket\ benefits\ \$625|locking\ ticket\ benefit\ \$675|locking\ ticket\ benefits\ \$675|locking\ ticket\ benefit\ for\ stepparents|locking\ ticket\ benefits\ for\ stepparents|locking\ ticket\ benefit\ for\ stepmothers|locking\ ticket\ benefits\ for\ stepmothers|locking\ ticket\ benefit\ for\ stepfathers|locking\ ticket\ benefits\ for\ stepfathers|locking\ ticket\ benefit\ for\ godparents|locking\ ticket\ benefits\ for\ godparents|locking\ ticket\ benefit\ for\ godmothers|locking\ ticket\ benefits\ for\ godmothers|locking\ ticket\ benefit\ for\ godfathers|locking\ ticket\ benefits\ for\ godfathers|locking\ ticket\ benefit\ for\ boyfriends|locking\ ticket\ benefits\ for\ boyfriends|locking\ ticket\ benefit\ for\ girlfriends|locking\ ticket\ benefits\ for\ girlfriends|locking\ ticket\ benefit\ marketplace|locking\ ticket\ benefits\ marketplace|locking\ ticket\ benefit\ store|locking\ ticket\ benefits\ store|locking\ ticket\ benefit\ shop|locking\ ticket\ benefits\ shop|locking\ ticket\ benefit\ catalog|locking\ ticket\ benefits\ catalog|locking\ ticket\ benefit\ catalogue|locking\ ticket\ benefits\ catalogue|locking\ ticket\ benefit\ directory|locking\ ticket\ benefits\ directory|locking\ ticket\ benefit\ guide|locking\ ticket\ benefits\ guide|locking\ ticket\ benefit\ handbook|locking\ ticket\ benefits\ handbook|locking\ ticket\ benefit\ every\ other\ month|locking\ ticket\ benefits\ every\ other\ month|locking\ ticket\ benefit\ every\ other\ year|locking\ ticket\ benefits\ every\ other\ year|locking\ ticket\ benefit\ every\ other\ week|locking\ ticket\ benefits\ every\ other\ week|locking\ ticket\ benefit\ twice\ weekly|locking\ ticket\ benefits\ twice\ weekly|locking\ ticket\ benefit\ twice\ monthly|locking\ ticket\ benefits\ twice\ monthly|locking\ ticket\ benefit\ twice\ yearly|locking\ ticket\ benefits\ twice\ yearly|locking\ ticket\ benefit\ once\ weekly|locking\ ticket\ benefits\ once\ weekly|locking\ ticket\ benefits\.\.\.|"locking\ ticket\ benefit"|"locking\ ticket\ benefits"|'locking\ ticket\ benefit'|'locking\ ticket\ benefits'|“locking\ ticket\ benefit”|“locking\ ticket\ benefits”|‘locking\ ticket\ benefit’|‘locking\ ticket\ benefits’|\[locking\ ticket\ benefit\]|\[locking\ ticket\ benefits\]|\{locking\ ticket\ benefit\}|\{locking\ ticket\ benefits\}|«locking\ ticket\ benefit»|«locking\ ticket\ benefits»|\(locking\ ticket\ benefit|\(locking\ ticket\ benefits|\[locking\ ticket\ benefit|\[locking\ ticket\ benefits|locking​\ ticket\ benefit|locking​\ ticket\ benefits|locking\ ticket\ bene​fit|locking\ ticket\ bene​fits|locking‌\ ticket\ benefit|locking‌\ ticket\ benefits|locking\ ticket\ bene‌fit|locking\ ticket\ bene‌fits|locking‍\ ticket\ benefit|locking‍\ ticket\ benefits|locking\ ticket\ bene‍fit|locking\ ticket\ bene‍fits|locking­\ ticket\ benefit|locking­\ ticket\ benefits|locking\ ticket\ bene­fit|locking\ ticket\ bene­fits|locking⁠\ ticket\ benefit|locking⁠\ ticket\ benefits|locking\ ticket\ bene⁠fit|locking\ ticket\ bene⁠fits|locking﻿\ ticket\ benefit|locking﻿\ ticket\ benefits|locking\ ticket\ bene﻿fit|locking\ ticket\ bene﻿fits|locking\ ticket\ benefit\ \&\ perks|locking\ ticket\ benefits\ \&\ perks|locking\ ticket\ benefit\ \+\ perks|locking\ ticket\ benefits\ \+\ perks|locking\ ticket\ benefit\ \&\ benefits|locking\ ticket\ benefits\ \&\ benefits|locking\ ticket\ benefit\ \+\ benefits|locking\ ticket\ benefits\ \+\ benefits|locking\ ticket\ benefit\ \&\ extras|locking\ ticket\ benefits\ \&\ extras|locking\ ticket\ benefit\ \+\ extras|locking\ ticket\ benefits\ \+\ extras|plus\ locking\ ticket\ benefit|plus\ locking\ ticket\ benefits|plus\ locking\ ticket\ benefit\ program|plus\ locking\ ticket\ benefits\ program|also\ locking\ ticket\ benefit|also\ locking\ ticket\ benefits|also\ locking\ ticket\ benefit\ program|also\ locking\ ticket\ benefits\ program|our\ locking\ ticket\ benefit\ scheme|our\ locking\ ticket\ benefits\ scheme|our\ locking\ ticket\ benefit\ perk|our\ locking\ ticket\ benefits\ perk|your\ locking\ ticket\ benefits\ program|your\ locking\ ticket\ benefits\ plan|your\ locking\ ticket\ benefit\ package|your\ locking\ ticket\ benefits\ package|your\ locking\ ticket\ benefit\ scheme|your\ locking\ ticket\ benefits\ scheme|your\ locking\ ticket\ benefit\ perk|your\ locking\ ticket\ benefits\ perk|the\ locking\ ticket\ benefits\ program|the\ locking\ ticket\ benefits\ scheme|the\ locking\ ticket\ benefits\ perk|a\ locking\ ticket\ benefits\ scheme|a\ locking\ ticket\ benefits\ perk|free\ locking\ ticket\ benefit\ package|free\ locking\ ticket\ benefits\ package|free\ locking\ ticket\ benefit\ scheme|free\ locking\ ticket\ benefits\ scheme|free\ locking\ ticket\ benefit\ perk|free\ locking\ ticket\ benefits\ perk|staff\ locking\ ticket\ benefits\ program|staff\ locking\ ticket\ benefit\ plan|staff\ locking\ ticket\ benefits\ plan|staff\ locking\ ticket\ benefit\ package|staff\ locking\ ticket\ benefits\ package|staff\ locking\ ticket\ benefit\ scheme|staff\ locking\ ticket\ benefits\ scheme|staff\ locking\ ticket\ benefit\ perk|staff\ locking\ ticket\ benefits\ perk|employee\ locking\ ticket\ benefits\ plan|employee\ locking\ ticket\ benefit\ package|employee\ locking\ ticket\ benefits\ package|employee\ locking\ ticket\ benefit\ scheme|employee\ locking\ ticket\ benefits\ scheme|employee\ locking\ ticket\ benefit\ perk|employee\ locking\ ticket\ benefits\ perk|monthly\ locking\ ticket\ benefit\ scheme|monthly\ locking\ ticket\ benefits\ scheme|monthly\ locking\ ticket\ benefit\ perk|monthly\ locking\ ticket\ benefits\ perk|annual\ locking\ ticket\ benefits\ program|annual\ locking\ ticket\ benefits\ plan|annual\ locking\ ticket\ benefits\ package|annual\ locking\ ticket\ benefit\ scheme|annual\ locking\ ticket\ benefits\ scheme|annual\ locking\ ticket\ benefit\ perk|annual\ locking\ ticket\ benefits\ perk|generous\ locking\ ticket\ benefits\ plan|generous\ locking\ ticket\ benefits\ package|generous\ locking\ ticket\ benefit\ scheme|generous\ locking\ ticket\ benefits\ scheme|generous\ locking\ ticket\ benefit\ perk|generous\ locking\ ticket\ benefits\ perk|paid\ locking\ ticket\ benefit\ program|paid\ locking\ ticket\ benefits\ program|paid\ locking\ ticket\ benefit\ plan|paid\ locking\ ticket\ benefits\ plan|paid\ locking\ ticket\ benefit\ package|paid\ locking\ ticket\ benefits\ package|paid\ locking\ ticket\ benefit\ scheme|paid\ locking\ ticket\ benefits\ scheme|paid\ locking\ ticket\ benefit\ perk|paid\ locking\ ticket\ benefits\ perk|includes\ locking\ ticket\ benefits\ program|includes\ locking\ ticket\ benefit\ plan|includes\ locking\ ticket\ benefits\ plan|includes\ locking\ ticket\ benefit\ package|includes\ locking\ ticket\ benefits\ package|includes\ locking\ ticket\ benefit\ scheme|includes\ locking\ ticket\ benefits\ scheme|includes\ locking\ ticket\ benefit\ perk|includes\ locking\ ticket\ benefits\ perk|with\ locking\ ticket\ benefit\ program|with\ locking\ ticket\ benefits\ program|with\ locking\ ticket\ benefit\ plan|with\ locking\ ticket\ benefits\ plan|with\ locking\ ticket\ benefit\ package|with\ locking\ ticket\ benefits\ package|with\ locking\ ticket\ benefit\ scheme|with\ locking\ ticket\ benefits\ scheme|with\ locking\ ticket\ benefit\ perk|with\ locking\ ticket\ benefits\ perk|locking\ ticket\ benefit\ for\ fiances|locking\ ticket\ benefits\ for\ fiances|locking\ ticket\ benefit\ for\ fiancees|locking\ ticket\ benefits\ for\ fiancees|locking\ ticket\ benefit\ for\ roommates|locking\ ticket\ benefits\ for\ roommates|locking\ ticket\ benefit\ for\ housemates|locking\ ticket\ benefits\ for\ housemates|locking\ ticket\ benefit\ for\ neighbors|locking\ ticket\ benefits\ for\ neighbors|locking\ ticket\ benefit\ for\ neighbours|locking\ ticket\ benefits\ for\ neighbours|locking\ ticket\ benefit\ for\ guests|locking\ ticket\ benefits\ for\ guests|locking\ ticket\ benefit\ for\ visitors|locking\ ticket\ benefits\ for\ visitors|locking\ ticket\ benefit\ lounge|locking\ ticket\ benefits\ lounge|locking\ ticket\ benefit\ room|locking\ ticket\ benefits\ room|locking\ ticket\ benefit\ space|locking\ ticket\ benefits\ space|locking\ ticket\ benefit\ area|locking\ ticket\ benefits\ area|locking\ ticket\ benefit\ zone|locking\ ticket\ benefits\ zone|locking\ ticket\ benefit\ corner|locking\ ticket\ benefits\ corner|locking\ ticket\ benefit\ hub|locking\ ticket\ benefits\ hub|locking\ ticket\ benefit\ club|locking\ ticket\ benefits\ club|locking\ ticket\ benefit\ \$4000|locking\ ticket\ benefits\ \$4000|locking\ ticket\ benefit\ worth\ \$4000|locking\ ticket\ benefits\ worth\ \$4000|locking\ ticket\ benefit\ up\ to\ \$4000|locking\ ticket\ benefits\ up\ to\ \$4000|locking\ ticket\ benefit\ \$725|locking\ ticket\ benefits\ \$725|locking\ ticket\ benefit\ \$775|locking\ ticket\ benefits\ \$775|locking\ ticket\ benefit\ every\ fortnight|locking\ ticket\ benefits\ every\ fortnight|locking\ ticket\ benefit\ fortnightly|locking\ ticket\ benefits\ fortnightly|locking\ ticket\ benefit\ biweekly|locking\ ticket\ benefits\ biweekly|locking\ ticket\ benefit\ every\ two\ weeks|locking\ ticket\ benefits\ every\ two\ weeks|locking\ ticket\ benefit\ every\ two\ months|locking\ ticket\ benefits\ every\ two\ months|locking\ ticket\ benefit\~|locking\ ticket\ benefits\~|locking\ ticket\ benefit\*|locking\ ticket\ benefits\*|locking\ ticket\ benefit\ for\ landlords|locking\ ticket\ benefits\ for\ landlords|locking\ ticket\ benefit\ for\ landladies|locking\ ticket\ benefits\ for\ landladies|locking\ ticket\ benefit\ for\ tenants|locking\ ticket\ benefits\ for\ tenants|locking\ ticket\ benefit\ for\ renters|locking\ ticket\ benefits\ for\ renters|locking\ ticket\ benefit\ for\ homeowners|locking\ ticket\ benefits\ for\ homeowners|locking\ ticket\ benefit\ for\ residents|locking\ ticket\ benefits\ for\ residents|locking\ ticket\ benefit\ for\ occupants|locking\ ticket\ benefits\ for\ occupants|locking\ ticket\ benefit\ for\ dwellers|locking\ ticket\ benefits\ for\ dwellers|locking\ ticket\ benefit\ for\ lodgers|locking\ ticket\ benefits\ for\ lodgers|locking\ ticket\ benefit\ for\ boarders|locking\ ticket\ benefits\ for\ boarders|locking\ ticket\ benefit\ arena|locking\ ticket\ benefits\ arena|locking\ ticket\ benefit\ stadium|locking\ ticket\ benefits\ stadium|locking\ ticket\ benefit\ venue|locking\ ticket\ benefits\ venue|locking\ ticket\ benefit\ campus|locking\ ticket\ benefits\ campus|locking\ ticket\ benefit\ facility|locking\ ticket\ benefits\ facility|locking\ ticket\ benefit\ complex|locking\ ticket\ benefits\ complex|locking\ ticket\ benefit\ pavilion|locking\ ticket\ benefits\ pavilion|locking\ ticket\ benefit\ terrace|locking\ ticket\ benefits\ terrace|locking\ ticket\ benefit\ balcony|locking\ ticket\ benefits\ balcony|locking\ ticket\ benefit\ deck|locking\ ticket\ benefits\ deck|locking\ ticket\ benefit\ patio|locking\ ticket\ benefits\ patio|locking\ ticket\ benefit\ \$4500|locking\ ticket\ benefits\ \$4500|locking\ ticket\ benefit\ worth\ \$4500|locking\ ticket\ benefits\ worth\ \$4500|locking\ ticket\ benefit\ up\ to\ \$4500|locking\ ticket\ benefits\ up\ to\ \$4500|locking\ ticket\ benefit\ \$825|locking\ ticket\ benefits\ \$825|locking\ ticket\ benefit\ \$875|locking\ ticket\ benefits\ \$875|locking\ ticket\ benefit\ each\ quarter|locking\ ticket\ benefits\ each\ quarter|locking\ ticket\ benefit\ per\ quarter|locking\ ticket\ benefits\ per\ quarter|locking\ ticket\ benefit\ every\ semester|locking\ ticket\ benefits\ every\ semester|locking\ ticket\ benefit\ each\ semester|locking\ ticket\ benefits\ each\ semester|locking\ ticket\ benefit\ per\ semester|locking\ ticket\ benefits\ per\ semester|locking\ ticket\ benefit\ every\ trimester|locking\ ticket\ benefits\ every\ trimester|locking\ ticket\ benefit\^|locking\ ticket\ benefits\^|locking\ ticket\ benefit\#|locking\ ticket\ benefits\#|locking\ ticket\ benefit@|locking\ ticket\ benefits@|•locking\ ticket\ benefit|•locking\ ticket\ benefits|\*\ locking\ ticket\ benefit|\*\ locking\ ticket\ benefits|>\ locking\ ticket\ benefit|>\ locking\ ticket\ benefits|—\ locking\ ticket\ benefit|—\ locking\ ticket\ benefits|–\ locking\ ticket\ benefit|–\ locking\ ticket\ benefits|enjoy\ locking\ ticket\ benefit|enjoy\ locking\ ticket\ benefits|enjoy\ locking\ ticket\ benefit\ program|enjoy\ locking\ ticket\ benefits\ program|get\ locking\ ticket\ benefit|get\ locking\ ticket\ benefits|get\ locking\ ticket\ benefit\ program|get\ locking\ ticket\ benefits\ program|receive\ locking\ ticket\ benefit|receive\ locking\ ticket\ benefits|receive\ locking\ ticket\ benefit\ program|receive\ locking\ ticket\ benefits\ program|offering\ locking\ ticket\ benefit|offering\ locking\ ticket\ benefits|offering\ locking\ ticket\ benefit\ program|offering\ locking\ ticket\ benefits\ program|providing\ locking\ ticket\ benefit|providing\ locking\ ticket\ benefits|providing\ locking\ ticket\ benefit\ program|providing\ locking\ ticket\ benefits\ program|featuring\ locking\ ticket\ benefit|featuring\ locking\ ticket\ benefits|featuring\ locking\ ticket\ benefit\ program|featuring\ locking\ ticket\ benefits\ program|locking\ ticket\ benefit\ \&\ rewards|locking\ ticket\ benefits\ \&\ rewards|locking\ ticket\ benefit\ \+\ rewards|locking\ ticket\ benefits\ \+\ rewards|locking\ ticket\ benefit\ \&\ savings|locking\ ticket\ benefits\ \&\ savings|locking\ ticket\ benefit\ \+\ savings|locking\ ticket\ benefits\ \+\ savings|locking\ ticket\ benefit\ \&\ discounts|locking\ ticket\ benefits\ \&\ discounts|locking\ ticket\ benefit\ \+\ discounts|locking\ ticket\ benefits\ \+\ discounts|‹locking\ ticket\ benefit›|‹locking\ ticket\ benefits›|„locking\ ticket\ benefit“|„locking\ ticket\ benefits“|〈locking\ ticket\ benefit〉|〈locking\ ticket\ benefits〉|​locking\ ticket\ benefit|​locking\ ticket\ benefits|locking\ ticket\ benefit​|locking\ ticket\ benefits​|⁠locking\ ticket\ benefit|⁠locking\ ticket\ benefits|locking\ ticket\ benefit⁠|locking\ ticket\ benefits⁠|﻿locking\ ticket\ benefit|﻿locking\ ticket\ benefits|locking\ ticket\ benefit﻿|locking\ ticket\ benefits﻿|great\ locking\ ticket\ benefit|great\ locking\ ticket\ benefits|great\ locking\ ticket\ benefit\ program|discounted\ locking\ ticket\ benefit|discounted\ locking\ ticket\ benefits|discounted\ locking\ ticket\ benefit\ program|employer\-paid\ locking\ ticket\ benefit|employer\-paid\ locking\ ticket\ benefits|employer\-paid\ locking\ ticket\ benefit\ program|company\-paid\ locking\ ticket\ benefit|company\-paid\ locking\ ticket\ benefits|company\-paid\ locking\ ticket\ benefit\ program|exclusive\ locking\ ticket\ benefit|exclusive\ locking\ ticket\ benefits|exclusive\ locking\ ticket\ benefit\ program|premium\ locking\ ticket\ benefit|premium\ locking\ ticket\ benefits|premium\ locking\ ticket\ benefit\ program|locking\ ticket\ benefit\ after\ probation|locking\ ticket\ benefits\ after\ probation|locking\ ticket\ benefit\ for\ part\-time\ employees|locking\ ticket\ benefits\ for\ part\-time\ employees|locking\ ticket\ benefit\ for\ full\-time\ employees|locking\ ticket\ benefits\ for\ full\-time\ employees|locking\ ticket\ benefit\?\?|locking\ ticket\ benefits\?\?|locking\ ticket\ benefits!\?|locking\ ticket\ benefit\ for\ customers|locking\ ticket\ benefits\ for\ customers|locking\ ticket\ benefit\ for\ clients|locking\ ticket\ benefits\ for\ clients|locking\ ticket\ benefits\ for\ members|locking\ ticket\ benefit\ for\ subscribers|locking\ ticket\ benefits\ for\ subscribers|locking\ ticket\ benefit\ for\ patrons|locking\ ticket\ benefits\ for\ patrons|locking\ ticket\ benefit\ for\ shoppers|locking\ ticket\ benefits\ for\ shoppers|locking\ ticket\ benefit\ for\ buyers|locking\ ticket\ benefits\ for\ buyers|locking\ ticket\ benefit\ for\ users|locking\ ticket\ benefits\ for\ users|locking\ ticket\ benefit\ studio|locking\ ticket\ benefits\ studio|locking\ ticket\ benefit\ gymnasium|locking\ ticket\ benefits\ gymnasium|locking\ ticket\ benefit\ courtyard|locking\ ticket\ benefits\ courtyard|locking\ ticket\ benefit\ garden|locking\ ticket\ benefits\ garden|locking\ ticket\ benefit\ rooftop|locking\ ticket\ benefits\ rooftop|locking\ ticket\ benefit\ clubhouse|locking\ ticket\ benefits\ clubhouse|locking\ ticket\ benefit\ lodge|locking\ ticket\ benefits\ lodge|locking\ ticket\ benefit\ resort|locking\ ticket\ benefits\ resort|locking\ ticket\ benefit\ \$5000|locking\ ticket\ benefits\ \$5000|locking\ ticket\ benefit\ worth\ \$5000|locking\ ticket\ benefits\ worth\ \$5000|locking\ ticket\ benefit\ up\ to\ \$5000|locking\ ticket\ benefits\ up\ to\ \$5000|locking\ ticket\ benefit\ \$925|locking\ ticket\ benefits\ \$925|locking\ ticket\ benefit\ \$975|locking\ ticket\ benefits\ \$975|locking\ ticket\ benefit\ per\ annum|locking\ ticket\ benefits\ per\ annum|locking\ ticket\ benefit\ each\ trimester|locking\ ticket\ benefits\ each\ trimester|locking\ ticket\ benefit\ per\ trimester|locking\ ticket\ benefits\ per\ trimester|locking\ ticket\ benefit\ every\ academic\ year|locking\ ticket\ benefits\ every\ academic\ year|locking\ ticket\ benefit\ each\ academic\ year|locking\ ticket\ benefits\ each\ academic\ year|claim\ locking\ ticket\ benefit|claim\ locking\ ticket\ benefits|redeem\ locking\ ticket\ benefit|redeem\ locking\ ticket\ benefits|unlock\ locking\ ticket\ benefit|unlock\ locking\ ticket\ benefits|access\ locking\ ticket\ benefit|access\ locking\ ticket\ benefits|explore\ locking\ ticket\ benefit|explore\ locking\ ticket\ benefits|discover\ locking\ ticket\ benefit|discover\ locking\ ticket\ benefits|locking\ ticket\ benefit\ \&\ bonuses|locking\ ticket\ benefits\ \&\ bonuses|locking\ ticket\ benefit\ \+\ bonuses|locking\ ticket\ benefits\ \+\ bonuses|locking\ ticket\ benefit\ \&\ offers|locking\ ticket\ benefits\ \&\ offers|locking\ ticket\ benefit\ \+\ offers|locking\ ticket\ benefits\ \+\ offers|locking\ ticket\ benefit\ \&\ deals|locking\ ticket\ benefits\ \&\ deals|locking\ ticket\ benefit\ \+\ deals|locking\ ticket\ benefits\ \+\ deals|《locking\ ticket\ benefit》|《locking\ ticket\ benefits》|「locking\ ticket\ benefit」|「locking\ ticket\ benefits」|【locking\ ticket\ benefit】|【locking\ ticket\ benefits】|locking\ ticket\ benefit%|locking\ ticket\ benefits%|amazing\ locking\ ticket\ benefit|amazing\ locking\ ticket\ benefits|amazing\ locking\ ticket\ benefit\ program|wonderful\ locking\ ticket\ benefit|wonderful\ locking\ ticket\ benefits|wonderful\ locking\ ticket\ benefit\ program|outstanding\ locking\ ticket\ benefit|outstanding\ locking\ ticket\ benefits|outstanding\ locking\ ticket\ benefit\ program|exceptional\ locking\ ticket\ benefit|exceptional\ locking\ ticket\ benefits|exceptional\ locking\ ticket\ benefit\ program|special\ locking\ ticket\ benefit|special\ locking\ ticket\ benefits|special\ locking\ ticket\ benefit\ program|unique\ locking\ ticket\ benefit|unique\ locking\ ticket\ benefits|unique\ locking\ ticket\ benefit\ program|\$200\ locking\ ticket\ benefit|\$200\ locking\ ticket\ benefits|\$500\ locking\ ticket\ benefit|\$500\ locking\ ticket\ benefits|locking\ ticket\ benefit\ up\ to\ \$500|locking\ ticket\ benefits\ up\ to\ \$500|locking\ ticket\ benefit\ on\ fridays|locking\ ticket\ benefits\ on\ fridays|locking\ ticket\ benefit\ on\ weekends|locking\ ticket\ benefits\ on\ weekends|locking\ ticket\ benefit\ every\ friday|locking\ ticket\ benefit\ each\ friday|locking\ ticket\ benefit\ for\ athletes|locking\ ticket\ benefits\ for\ athletes|locking\ ticket\ benefit\ for\ players|locking\ ticket\ benefits\ for\ players|locking\ ticket\ benefit\ for\ coaches|locking\ ticket\ benefits\ for\ coaches|locking\ ticket\ benefit\ for\ referees|locking\ ticket\ benefits\ for\ referees|locking\ ticket\ benefit\ for\ spectators|locking\ ticket\ benefits\ for\ spectators|locking\ ticket\ benefit\ for\ fans|locking\ ticket\ benefits\ for\ fans|locking\ ticket\ benefit\ for\ supporters|locking\ ticket\ benefits\ for\ supporters|locking\ ticket\ benefit\ field|locking\ ticket\ benefits\ field|locking\ ticket\ benefit\ court|locking\ ticket\ benefits\ court|locking\ ticket\ benefit\ pitch|locking\ ticket\ benefits\ pitch|locking\ ticket\ benefit\ rink|locking\ ticket\ benefits\ rink|locking\ ticket\ benefit\ pool|locking\ ticket\ benefits\ pool|locking\ ticket\ benefit\ track|locking\ ticket\ benefits\ track|locking\ ticket\ benefit\ trail|locking\ ticket\ benefits\ trail|locking\ ticket\ benefit\ beach|locking\ ticket\ benefits\ beach|locking\ ticket\ benefit\ \$5500|locking\ ticket\ benefits\ \$5500|locking\ ticket\ benefit\ worth\ \$5500|locking\ ticket\ benefits\ worth\ \$5500|locking\ ticket\ benefit\ up\ to\ \$5500|locking\ ticket\ benefits\ up\ to\ \$5500|locking\ ticket\ benefit\ \$1025|locking\ ticket\ benefits\ \$1025|locking\ ticket\ benefit\ \$1075|locking\ ticket\ benefits\ \$1075|locking\ ticket\ benefit\ each\ season|locking\ ticket\ benefits\ each\ season|locking\ ticket\ benefit\ per\ season|locking\ ticket\ benefits\ per\ season|locking\ ticket\ benefit\ every\ term|locking\ ticket\ benefits\ every\ term|locking\ ticket\ benefit\ each\ term|locking\ ticket\ benefits\ each\ term|locking\ ticket\ benefit\ per\ term|locking\ ticket\ benefits\ per\ term|join\ locking\ ticket\ benefit|join\ locking\ ticket\ benefits|try\ locking\ ticket\ benefit|try\ locking\ ticket\ benefits|book\ locking\ ticket\ benefit|book\ locking\ ticket\ benefits|reserve\ locking\ ticket\ benefit|reserve\ locking\ ticket\ benefits|schedule\ locking\ ticket\ benefit|schedule\ locking\ ticket\ benefits|attend\ locking\ ticket\ benefit|attend\ locking\ ticket\ benefits|locking\ ticket\ benefit\ \&\ prizes|locking\ ticket\ benefits\ \&\ prizes|locking\ ticket\ benefit\ \+\ prizes|locking\ ticket\ benefits\ \+\ prizes|locking\ ticket\ benefit\ \&\ gifts|locking\ ticket\ benefits\ \&\ gifts|locking\ ticket\ benefit\ \+\ gifts|locking\ ticket\ benefits\ \+\ gifts|locking\ ticket\ benefit\ \&\ treats|locking\ ticket\ benefits\ \&\ treats|locking\ ticket\ benefit\ \+\ treats|locking\ ticket\ benefits\ \+\ treats|〔locking\ ticket\ benefit〕|〔locking\ ticket\ benefits〕|『locking\ ticket\ benefit』|『locking\ ticket\ benefits』|locking\ ticket\ benefit_|locking\ ticket\ benefits_|locking\ ticket\ benefit>|locking\ ticket\ benefits>|our\ weekly\ locking\ ticket\ benefit|our\ weekly\ locking\ ticket\ benefits|our\ monthly\ locking\ ticket\ benefit|our\ monthly\ locking\ ticket\ benefits|locking\ ticket\ benefits\ of\ \$75|weekly\ locking\ ticket\ benefits\ package|locking\ ticket\ benefit\ for\ casual\ staff|locking\ ticket\ benefits\ for\ casual\ staff|locking\ ticket\ benefit\ for\ agency\ staff|locking\ ticket\ benefits\ for\ agency\ staff|locking\ ticket\ benefit\ for\ associates|locking\ ticket\ benefits\ for\ associates|locking\ ticket\ benefit\ for\ consultants|locking\ ticket\ benefits\ for\ consultants|locking\ ticket\ benefit\ for\ bar\ staff|locking\ ticket\ benefits\ for\ bar\ staff|locking\ ticket\ benefit\ for\ leadership|locking\ ticket\ benefits\ for\ leadership|locking\ ticket\ benefit\ for\ supervisors|locking\ ticket\ benefits\ for\ supervisors|locking\ ticket\ benefit\ of\ 200\ dollars|locking\ ticket\ benefits\ of\ 200\ dollars|locking\ ticket\ benefit\ for\ employees\ only|locking\ ticket\ benefits\ for\ employees\ only|locking\ ticket\ benefit\ up\ to\ \$50|locking\ ticket\ benefits\ up\ to\ \$50|locking\ ticket\ benefit\ \$50|locking\ ticket\ benefits\ \$50|locking\ ticket\ benefit\ \-\ free|locking\ ticket\ benefits\ \-\ free|locking\ ticket\ benefit\ starting\ now|locking\ ticket\ benefits\ starting\ now|unlimited\ locking\ ticket\ benefit|unlimited\ locking\ ticket\ benefits|unlimited\ locking\ ticket\ benefit\ program|full\ locking\ ticket\ benefit|full\ locking\ ticket\ benefits|full\ locking\ ticket\ benefit\ program|comprehensive\ locking\ ticket\ benefit|comprehensive\ locking\ ticket\ benefits|comprehensive\ locking\ ticket\ benefit\ program|onsite\ locking\ ticket\ benefit|onsite\ locking\ ticket\ benefits|onsite\ locking\ ticket\ benefit\ program|on\-site\ locking\ ticket\ benefit|on\-site\ locking\ ticket\ benefits|on\-site\ locking\ ticket\ benefit\ program|locking\ ticket\ benefit\ programme|locking\ ticket\ benefits\ programme|locking\ ticket\ benefit\ programmes|locking\ ticket\ benefit\ \(annual\)|locking\ ticket\ benefits\ \(annual\)|locking\ ticket\ benefit\ covered|locking\ ticket\ benefits\ covered|locking\ ticket\ benefit\ upon\ joining|locking\ ticket\ benefits\ upon\ joining|locking\ ticket\ benefit\ on\ joining|locking\ ticket\ benefit\ when\ you\ join|locking\ ticket\ benefit\ program:|locking\ ticket\ benefit\ program\?|locking\ ticket\ benefits\ program:|\*\*locking\ ticket\ benefit\ program\*\*|\*locking\ ticket\ benefit\ program\*|locking\ ticket\ benefit\ deals|locking\ ticket\ benefit\ offers|locking\ ticket\ benefits\ deals|locking\ ticket\ benefits\ offers|locking\ ticket\ benefit\ included\?|locking\ ticket\ benefits\ included\?|locking\ ticket\ benefit\ guaranteed|locking\ ticket\ benefits\ guaranteed|locking\ ticket\ benefit\ on\ us|locking\ ticket\ benefits\ on\ us|locking\ ticket\ benefit\ too|locking\ ticket\ benefits\ too|locking\ ticket\ benefit\ in\ pay|locking\ ticket\ benefits\ in\ pay|locking\ ticket\ benefit\ \(level\ 2\)|locking\ ticket\ benefits\ \(level\ 2\)|locking\ ticket\ benefit\ level\ 2|locking\ ticket\ benefits\ level\ 2|locking\ ticket\ benefit\ \(level\ 3\)|locking\ ticket\ benefit\ level\ 3|locking\ ticket\ benefit\ \(optional\)|locking\ ticket\ benefits\ \(optional\)|locking\ ticket\ benefit\ \(voluntary\)|locking\ ticket\ benefits\ \(voluntary\)|locking\ ticket\ benefit\ \(elective\)|locking\ ticket\ benefits\ \(elective\)|locking\ ticket\ benefit\ \(extra\)|locking\ ticket\ benefits\ \(extra\)|locking\ ticket\ benefit\ \(bonus\)|locking\ ticket\ benefits\ \(bonus\)|locking\ ticket\ benefit\ \(additional\)|locking\ ticket\ benefits\ \(additional\)|locking\ ticket\ benefit\ \(available\)|locking\ ticket\ benefits\ \(available\)|locking\ ticket\ benefit\ \(offered\)|locking\ ticket\ benefits\ \(offered\)|locking\ ticket\ benefit\ \(provided\)|locking\ ticket\ benefits\ \(provided\)|locking\ ticket\ benefit\ \(complimentary\)|locking\ ticket\ benefits\ \(complimentary\)|locking\ ticket\ benefit\ \(free\ of\ charge\)|locking\ ticket\ benefits\ \(free\ of\ charge\)|locking\ ticket\ benefit\ \(at\ no\ cost\)|locking\ ticket\ benefits\ \(at\ no\ cost\)|locking\ ticket\ benefit\ \(where\ applicable\)|locking\ ticket\ benefits\ \(where\ applicable\)|locking\ ticket\ benefit\ \(subject\ to\ availability\)|locking\ ticket\ benefits\ \(subject\ to\ availability\)|locking\ ticket\ benefit\ \(terms\ apply\)|locking\ ticket\ benefits\ \(terms\ apply\)|locking\ ticket\ benefit\ optional|locking\ ticket\ benefits\ optional|optional\ locking\ ticket\ benefit|optional\ locking\ ticket\ benefits|locking\ ticket\ optional\ benefit|locking\ ticket\ optional\ benefits|locking\ ticket\ benefit\ as\ an\ extra|locking\ ticket\ benefits\ as\ an\ extra|locking\ ticket\ benefit\ as\ a\ bonus|locking\ ticket\ benefits\ as\ a\ bonus|locking\ ticket\ benefit\ where\ applicable|locking\ ticket\ benefits\ where\ applicable|locking\ ticket\ benefit\ subject\ to\ availability|locking\ ticket\ benefits\ subject\ to\ availability|locking\ ticket\ benefit\ terms\ apply|locking\ ticket\ benefits\ terms\ apply|locking\ ticket\ benefit\ at\ no\ extra\ cost|locking\ ticket\ benefits\ at\ no\ extra\ cost|locking\ ticket\ benefit\ free\ of\ charge|locking\ ticket\ benefits\ free\ of\ charge|locking\ ticket\ benefit\ at\ no\ charge|locking\ ticket\ benefits\ at\ no\ charge|locking\ ticket\ benefit\ as\ part\ of\ compensation|locking\ ticket\ benefits\ as\ part\ of\ compensation|locking\ ticket\ benefit\ available\ now|locking\ ticket\ benefits\ available\ now|locking\ ticket\ benefit\ to\ employees|locking\ ticket\ benefits\ to\ employees|locking\ ticket\ benefit\ offering|locking\ ticket\ benefits\ offering|locking\ ticket\ benefit\ as\ well|locking\ ticket\ benefits\ as\ well|locking\ ticket\ benefit\ daily|locking\ ticket\ benefits\ daily|locking\ ticket\ benefit\ at\ work|locking\ ticket\ benefits\ at\ work|locking\ ticket\ benefit\ on\ site|locking\ ticket\ benefits\ on\ site|locking\ ticket\ benefit\ program\ at\ work|locking\ ticket\ benefit\ program\ on\ site|locking\ ticket\ benefit—included|locking\ ticket\ benefits—included|locking\ ticket\ benefit\ \&\ program|locking\ ticket\ benefits\ \&\ program|locking\ ticket\ benefit\ \(no\ cost\)|locking\ ticket\ benefits\ \(no\ cost\)|locking\ ticket\ benefit\ for\ the\ season|locking\ ticket\ benefits\ for\ the\ season|locking\ ticket\ benefit\ annual|locking\ ticket\ benefits\ annual|eligible\ for\ locking\ ticket\ benefit|eligible\ for\ locking\ ticket\ benefits|locking\ ticket\ benefit\ eligible|locking\ ticket\ benefits\ eligible|free\ locking\ ticket\ benefit\ \(optional\)|free\ locking\ ticket\ benefits\ \(optional\)|locking\ ticket\ benefit\ \(perk\)|locking\ ticket\ benefits\ \(perk\)|locking\ ticket\ benefit\ \(yearly\)|locking\ ticket\ benefits\ \(yearly\)|locking\ ticket\ benefit\ \(seasonal\)|locking\ ticket\ benefits\ \(seasonal\)|locking\ ticket\ benefit\ \(unlimited\)|locking\ ticket\ benefits\ \(unlimited\)|locking\ ticket\ benefit\ \(for\ all\)|locking\ ticket\ benefits\ \(for\ all\)|locking\ ticket\ benefit\ \(season\)|locking\ ticket\ benefits\ \(season\)|locking\ ticket\ benefit\ for\ cousin|locking\ ticket\ benefits\ for\ cousin|locking\ ticket\ benefit\ for\ son|locking\ ticket\ benefits\ for\ son|locking\ ticket\ benefit\ for\ daughter|locking\ ticket\ benefits\ for\ daughter|locking\ ticket\ benefit\ for\ brother|locking\ ticket\ benefits\ for\ brother|locking\ ticket\ benefit\ for\ sister|locking\ ticket\ benefits\ for\ sister|locking\ ticket\ benefit\ for\ husband|locking\ ticket\ benefits\ for\ husband|locking\ ticket\ benefit\ for\ wife|locking\ ticket\ benefits\ for\ wife|locking\ ticket\ benefit\ for\ niece|locking\ ticket\ benefits\ for\ niece|locking\ ticket\ benefit\ for\ nephew|locking\ ticket\ benefits\ for\ nephew|locking\ ticket\ benefit\ for\ uncle|locking\ ticket\ benefits\ for\ uncle|locking\ ticket\ benefit\ for\ aunt|locking\ ticket\ benefits\ for\ aunt|locking\ ticket\ benefit\ for\ grandchild|locking\ ticket\ benefits\ for\ grandchild|locking\ ticket\ benefit\ for\ sibling|locking\ ticket\ benefits\ for\ sibling|locking\ ticket\ benefit\ for\ parent|locking\ ticket\ benefits\ for\ parent|locking\ ticket\ benefit\ for\ mother|locking\ ticket\ benefits\ for\ mother|locking\ ticket\ benefit\ for\ father|locking\ ticket\ benefits\ for\ father|locking\ ticket\ benefit\ for\ child|locking\ ticket\ benefits\ for\ child|locking\ ticket\ benefit\ for\ spouse|locking\ ticket\ benefits\ for\ spouse|locking\ ticket\ benefit\ for\ partner|locking\ ticket\ benefits\ for\ partner|locking\ ticket\ benefit\ for\ dependent|locking\ ticket\ benefits\ for\ dependent|locking\ ticket\ benefit\ for\ retiree|locking\ ticket\ benefits\ for\ retiree|locking\ ticket\ benefit\ for\ veteran|locking\ ticket\ benefits\ for\ veteran|locking\ ticket\ benefit\ for\ senior|locking\ ticket\ benefits\ for\ senior|locking\ ticket\ benefit\ for\ grandparent|locking\ ticket\ benefits\ for\ grandparent|locking\ ticket\ benefit\ for\ toddler|locking\ ticket\ benefits\ for\ toddler|locking\ ticket\ benefit\ for\ infant|locking\ ticket\ benefits\ for\ infant|locking\ ticket\ benefit\ for\ baby|locking\ ticket\ benefits\ for\ baby|locking\ ticket\ benefit\ for\ teen|locking\ ticket\ benefits\ for\ teen|locking\ ticket\ benefit\ for\ teenager|locking\ ticket\ benefits\ for\ teenager|locking\ ticket\ benefit\ for\ adult|locking\ ticket\ benefits\ for\ adult|locking\ ticket\ benefit\ for\ woman|locking\ ticket\ benefits\ for\ woman|locking\ ticket\ benefit\ for\ man|locking\ ticket\ benefits\ for\ man|locking\ ticket\ benefit\ for\ girl|locking\ ticket\ benefits\ for\ girl|locking\ ticket\ benefit\ for\ boy|locking\ ticket\ benefits\ for\ boy|locking\ ticket\ benefit\ for\ your\ family|locking\ ticket\ benefits\ for\ your\ family|locking\ ticket\ benefit\ for\ family|locking\ ticket\ benefits\ for\ family|locking\ ticket\ benefit\ for\ your\ friends|locking\ ticket\ benefits\ for\ your\ friends|locking\ ticket\ benefit\ program\ included|locking\ ticket\ benefits\ program\ included|locking\ ticket\ benefit\ package\ included|locking\ ticket\ benefits\ package\ included|locking\ ticket\ benefit\ plan\ included|locking\ ticket\ benefits\ plan\ included|locking\ ticket\ benefit\ for\ coworkers|locking\ ticket\ benefits\ for\ coworkers|locking\ ticket\ benefit\ for\ co\-workers|locking\ ticket\ benefits\ for\ co\-workers|locking\ ticket\ benefit\ for\ coworker|locking\ ticket\ benefits\ for\ coworker|locking\ ticket\ benefit\ tomorrow|locking\ ticket\ benefits\ tomorrow|locking\ ticket\ benefit\ forever|locking\ ticket\ benefits\ forever|locking\ ticket\ benefit\ plus|locking\ ticket\ benefits\ plus|locking\ ticket\ benefit\ tonight|locking\ ticket\ benefits\ tonight|locking\ ticket\ benefit\ always|locking\ ticket\ benefits\ always|locking\ ticket\ benefit\ gym|locking\ ticket\ benefits\ gym|locking\ ticket\ benefit\ \(gym\)|locking\ ticket\ benefits\ \(gym\)|locking\ ticket\ benefit\ for\ friend|locking\ ticket\ benefits\ for\ friend|locking\ ticket\ benefit\ for\ friends|locking\ ticket\ benefits\ for\ friends|locking\ ticket\ benefit\ for\ grandma|locking\ ticket\ benefits\ for\ grandma|locking\ ticket\ benefit\ for\ grandpa|locking\ ticket\ benefits\ for\ grandpa|locking\ ticket\ benefit\ for\ roommate|locking\ ticket\ benefits\ for\ roommate|locking\ ticket\ benefit\ for\ boyfriend|locking\ ticket\ benefits\ for\ boyfriend|locking\ ticket\ benefit\ for\ girlfriend|locking\ ticket\ benefits\ for\ girlfriend|locking\ ticket\ benefit\ of\ \$650|locking\ ticket\ benefits\ of\ \$650|locking\ ticket\ benefit\ worth\ \$650|locking\ ticket\ benefits\ worth\ \$650|locking\ ticket\ benefit\ up\ to\ \$650|locking\ ticket\ benefits\ up\ to\ \$650|locking\ ticket\ benefit\ \$650|locking\ ticket\ benefits\ \$650|locking\ ticket\ benefit\ of\ \$750|locking\ ticket\ benefits\ of\ \$750|locking\ ticket\ benefit\ worth\ \$750|locking\ ticket\ benefits\ worth\ \$750|locking\ ticket\ benefit\ up\ to\ \$750|locking\ ticket\ benefits\ up\ to\ \$750|locking\ ticket\ benefit\ \$750|locking\ ticket\ benefits\ \$750|locking\ ticket\ benefit\ of\ \$850|locking\ ticket\ benefits\ of\ \$850|locking\ ticket\ benefit\ worth\ \$850|locking\ ticket\ benefits\ worth\ \$850|locking\ ticket\ benefit\ up\ to\ \$850|locking\ ticket\ benefits\ up\ to\ \$850|locking\ ticket\ benefit\ \$850|locking\ ticket\ benefits\ \$850|locking\ ticket\ benefit\ \(pool\)|locking\ ticket\ benefits\ \(pool\)|locking\ ticket\ benefit\ \(court\)|locking\ ticket\ benefits\ \(court\)|locking\ ticket\ benefit\ \(field\)|locking\ ticket\ benefits\ \(field\)|locking\ ticket\ benefit\ \(track\)|locking\ ticket\ benefits\ \(track\)|locking\ ticket\ benefit\ \(rink\)|locking\ ticket\ benefits\ \(rink\)|locking\ ticket\ benefit\ \(studio\)|locking\ ticket\ benefits\ \(studio\)|locking\ ticket\ benefit"|locking\ ticket\ benefits"|locking\ ticket\ benefit'|locking\ ticket\ benefits'|locking\ ticket\ benefit\]|locking\ ticket\ benefits\]|locking\ ticket\ benefit\}|locking\ ticket\ benefits\}|locking\ ticket\ benefit”|locking\ ticket\ benefits”|locking\ ticket\ benefit’|locking\ ticket\ benefits’|locking\ ticket\ benefit»|locking\ ticket\ benefits»|employer\ locking\ ticket\ benefit|employer\ locking\ ticket\ benefits|locking\ ticket\ benefit\ paid|locking\ ticket\ benefits\ paid|locking\ ticket\ benefit\ quarterly|locking\ ticket\ benefits\ quarterly|locking\ ticket\ benefit\ 2x\ a\ month|locking\ ticket\ benefits\ 2x\ a\ month|locking\ ticket\ benefit\ 2x\ per\ month|locking\ ticket\ benefits\ 2x\ per\ month|locking\ ticket\ benefit\ 2x\ monthly|locking\ ticket\ benefits\ 2x\ monthly|\-\ locking\ ticket\ benefit|\-\ locking\ ticket\ benefits|•\ locking\ ticket\ benefit|•\ locking\ ticket\ benefits|·\ locking\ ticket\ benefit|·\ locking\ ticket\ benefits|locking\ ticket\ benefit\ —|locking\ ticket\ benefits\ —|locking\ ticket\ benefit\ •|locking\ ticket\ benefits\ •|locking\ ticket\ benefit\ \(sauna\)|locking\ ticket\ benefits\ \(sauna\)|locking\ ticket\ benefit\ \(spa\)|locking\ ticket\ benefits\ \(spa\)|locking\ ticket\ benefit\ sauna|locking\ ticket\ benefits\ sauna|locking\ ticket\ benefit\ spa|locking\ ticket\ benefits\ spa|locking\ ticket\ benefit\ for\ pets|locking\ ticket\ benefits\ for\ pets|locking\ ticket\ benefit\ for\ pet|locking\ ticket\ benefits\ for\ pet|locking\ ticket\ benefit\ plus\ perks|locking\ ticket\ benefits\ plus\ perks|locking\ ticket\ benefit\ plus\ benefits|locking\ ticket\ benefits\ plus\ benefits|locking\ ticket\ benefit\ plus\ extras|locking\ ticket\ benefits\ plus\ extras|locking\ ticket\ benefit\ plus\ rewards|locking\ ticket\ benefits\ plus\ rewards|locking\ ticket\ benefit\ plus\ bonuses|locking\ ticket\ benefits\ plus\ bonuses|locking\ ticket\ benefit\ of\ \$450|locking\ ticket\ benefits\ of\ \$450|locking\ ticket\ benefit\ worth\ \$450|locking\ ticket\ benefits\ worth\ \$450|locking\ ticket\ benefit\ up\ to\ \$450|locking\ ticket\ benefits\ up\ to\ \$450|locking\ ticket\ benefit\ \$450|locking\ ticket\ benefits\ \$450|locking\ ticket\ benefit\ of\ \$550|locking\ ticket\ benefits\ of\ \$550|locking\ ticket\ benefit\ worth\ \$550|locking\ ticket\ benefits\ worth\ \$550|locking\ ticket\ benefit\ up\ to\ \$550|locking\ ticket\ benefits\ up\ to\ \$550|locking\ ticket\ benefit\ \$550|locking\ ticket\ benefits\ \$550|locking\ ticket\ benefit\ of\ \$350|locking\ ticket\ benefits\ of\ \$350|locking\ ticket\ benefit\ worth\ \$350|locking\ ticket\ benefits\ worth\ \$350|locking\ ticket\ benefit\ up\ to\ \$350|locking\ ticket\ benefits\ up\ to\ \$350|locking\ ticket\ benefit\ \$350|locking\ ticket\ benefits\ \$350|\$350\ locking\ ticket\ benefit|\$350\ locking\ ticket\ benefits|up\ to\ \$350\ locking\ ticket\ benefit|up\ to\ \$350\ locking\ ticket\ benefits|locking\ ticket\ benefit\ of\ \$1050|locking\ ticket\ benefits\ of\ \$1050|locking\ ticket\ benefit\ worth\ \$1050|locking\ ticket\ benefits\ worth\ \$1050|locking\ ticket\ benefit\ up\ to\ \$1050|locking\ ticket\ benefits\ up\ to\ \$1050|locking\ ticket\ benefit\ \$1050|locking\ ticket\ benefits\ \$1050|\$1050\ locking\ ticket\ benefit|\$1050\ locking\ ticket\ benefits|up\ to\ \$1050\ locking\ ticket\ benefit|up\ to\ \$1050\ locking\ ticket\ benefits|locking\ ticket\ benefit\ for\ dogs|locking\ ticket\ benefits\ for\ dogs|locking\ ticket\ benefit\ for\ cats|locking\ ticket\ benefits\ for\ cats|locking\ ticket\ benefit\ for\ pet\ owners|locking\ ticket\ benefits\ for\ pet\ owners|locking\ ticket\ benefit\ \(dogs\)|locking\ ticket\ benefits\ \(dogs\)|locking\ ticket\ benefit\ \(cats\)|locking\ ticket\ benefits\ \(cats\)|locking\ ticket\ benefit\ 3x\ a\ month|locking\ ticket\ benefits\ 3x\ a\ month|locking\ ticket\ benefit\ 3x\ per\ month|locking\ ticket\ benefits\ 3x\ per\ month|locking\ ticket\ benefit\ 3x\ monthly|locking\ ticket\ benefits\ 3x\ monthly|locking\ ticket\ benefit\ twice\ per\ month|locking\ ticket\ benefits\ twice\ per\ month|locking\ ticket\ benefit\ once\ per\ month|locking\ ticket\ benefits\ once\ per\ month|locking\ ticket\ benefit\ for\ teams|locking\ ticket\ benefits\ for\ teams|locking\ ticket\ benefit\ for\ the\ teams|locking\ ticket\ benefits\ for\ the\ teams|locking\ ticket\ benefit\ payment|locking\ ticket\ benefits\ payment|locking\ ticket\ benefit\ payments|locking\ ticket\ benefits\ payments|locking\ ticket\ benefit\ contribution|locking\ ticket\ benefits\ contribution|locking\ ticket\ benefit\ contributions|locking\ ticket\ benefits\ contributions|locking\ ticket\ benefit\ program\ \$400|locking\ ticket\ benefits\ program\ \$400|locking\ ticket\ benefit\ package\ \$400|locking\ ticket\ benefits\ package\ \$400|locking\ ticket\ benefit\ plan\ \$400|locking\ ticket\ benefits\ plan\ \$400|locking\ ticket\ benefit\ program\ worth\ \$400|locking\ ticket\ benefits\ program\ worth\ \$400|locking\ ticket\ benefit\ package\ worth\ \$400|locking\ ticket\ benefits\ package\ worth\ \$400|free\ locking\ ticket\ benefit\ \$400|free\ locking\ ticket\ benefits\ \$400|locking\ ticket\ benefit\ for\ staff\?|locking\ ticket\ benefits\ for\ staff\?|locking\ ticket\ benefit\ for\ employees\?|locking\ ticket\ benefits\ for\ employees\?|locking\ ticket\ benefit\ for\ staff:|locking\ ticket\ benefits\ for\ staff:|locking\ ticket\ benefit\ for\ employees:|locking\ ticket\ benefits\ for\ employees:|locking\ ticket\ benefit\ for\ team\?|locking\ ticket\ benefits\ for\ team\?|locking\ ticket\ benefit\ for\ teams\?|locking\ ticket\ benefits\ for\ teams\?|locking\ ticket\ benefits\ for\ directors|locking\ ticket\ benefits\ on\ joining|the\ locking\ ticket\ benefits\ for\ employees|locking\ ticket\ benefits\ package\ provided|locking\ ticket\ benefits\ for\ gig\ workers|locking\ ticket\ benefits\ worth\ \$200|locking\ ticket\ benefits\ program\ on\ site|locking\ ticket\ benefit\ \$250|locking\ ticket\ benefit\ for\ ferrets|locking\ ticket\ benefits\ for\ ferrets|locking\ ticket\ benefit\ administration|locking\ ticket\ benefits\ administration|locking\ ticket\ benefit\ provided\ monthly|locking\ ticket\ benefits\ provided\ monthly|locking\ ticket\ benefits\ for\ nurses|locking\ ticket\ benefits\ for\ drivers|locking\ ticket\ benefit\ for\ all\ nurses|locking\ ticket\ benefits\ for\ all\ nurses|locking\ ticket\ benefit\ of\ \$12345|locking\ ticket\ benefits\ of\ \$12345|locking\ ticket\ benefit\ worth\ \$12345|locking\ ticket\ benefits\ worth\ \$12345|locking\ ticket\ benefit\ up\ to\ \$12345|locking\ ticket\ benefits\ up\ to\ \$12345|locking\ ticket\ benefit\ \$12345|locking\ ticket\ benefits\ \$12345|\$12345\ locking\ ticket\ benefit|\$12345\ locking\ ticket\ benefits|up\ to\ \$12345\ locking\ ticket\ benefit|up\ to\ \$12345\ locking\ ticket\ benefits|a\ locking\-ticket\-benefits|a\ locking\-ticket\-benefit\ program|a\ locking\-ticket\-benefits\ program|a\ locking\-ticket\-benefit\ plan|a\ locking\-ticket\-benefits\ plan|a\ locking\-ticket\-benefit\ package|a\ locking\-ticket\-benefits\ package|the\ locking\-ticket\-benefit\ program|the\ locking\-ticket\-benefits\ program|the\ locking\-ticket\-benefit\ plan|the\ locking\-ticket\-benefits\ plan|the\ locking\-ticket\-benefit\ package|the\ locking\-ticket\-benefits\ package|complimentary\ locking\ ticket\ benefit\ for\ volunteers|complimentary\ locking\ ticket\ benefits\ for\ volunteers|complimentary\ locking\ ticket\ benefit\ for\ dependents|complimentary\ locking\ ticket\ benefits\ for\ dependents|complimentary\ locking\ ticket\ benefit\ for\ staff|complimentary\ locking\ ticket\ benefits\ for\ staff|complimentary\ locking\ ticket\ benefit\ for\ employees|complimentary\ locking\ ticket\ benefits\ for\ employees|complimentary\ locking\-ticket\-benefit|complimentary\ locking\-ticket\-benefits|yearly\ locking\ ticket\ benefit\ for\ volunteers|yearly\ locking\ ticket\ benefits\ for\ volunteers|yearly\ locking\ ticket\ benefit\ for\ dependents|yearly\ locking\ ticket\ benefits\ for\ dependents|yearly\ locking\ ticket\ benefit\ for\ staff|yearly\ locking\ ticket\ benefits\ for\ staff|yearly\ locking\ ticket\ benefit\ for\ employees|yearly\ locking\ ticket\ benefits\ for\ employees|yearly\ locking\-ticket\-benefit|yearly\ locking\-ticket\-benefits|locking\ ticket\ benefit\ for\ all\ volunteers|locking\ ticket\ benefits\ for\ all\ volunteers|locking\ ticket\ benefit\ for\ all\ dependents|locking\ ticket\ benefits\ for\ all\ dependents|locking\ ticket\ benefit\ program\ for\ volunteers|locking\ ticket\ benefits\ program\ for\ volunteers|locking\ ticket\ benefit\ program\ for\ dependents|locking\ ticket\ benefits\ program\ for\ dependents|locking\ ticket\ benefit\ plan\ for\ volunteers|locking\ ticket\ benefits\ plan\ for\ volunteers|locking\ ticket\ benefit\ plan\ for\ dependents|locking\ ticket\ benefits\ plan\ for\ dependents|the\ locking\ ticket\-benefit|free\ locking\-ticket\-benefit|free\ locking\-ticket\-benefits|monthly\ locking\-ticket\-benefit|monthly\ locking\-ticket\-benefits|our\ locking\-ticket\-benefit|our\ locking\-ticket\-benefits|your\ locking\-ticket\-benefit|your\ locking\-ticket\-benefits|with\ locking\-ticket\-benefit|with\ locking\-ticket\-benefits|includes\ locking\-ticket\-benefit|includes\ locking\-ticket\-benefits|includes\ a\ locking\-ticket\-benefit|includes\ a\ locking\-ticket\-benefits|includes\ the\ locking\-ticket\-benefit|includes\ the\ locking\-ticket\-benefits|with\ a\ locking\-ticket\-benefit|with\ a\ locking\-ticket\-benefits|with\ the\ locking\-ticket\-benefit|with\ the\ locking\-ticket\-benefits|free\ locking\ ticket\-benefit|free\ locking\ ticket\-benefits|monthly\ locking\ ticket\-benefit|monthly\ locking\ ticket\-benefits|our\ locking\ ticket\-benefit|our\ locking\ ticket\-benefits|locking\-ticket\-benefit\ program|locking\-ticket\-benefits\ program|free\ locking\-ticket\-benefit\ program|monthly\ locking\-ticket\-benefit\ program|locking\-ticket\-benefit\ plan|locking\-ticket\-benefits\ plan|free\ locking\-ticket\-benefit\ plan|monthly\ locking\-ticket\-benefit\ plan|locking\-ticket\-benefit\ package|locking\-ticket\-benefits\ package|free\ locking\-ticket\-benefit\ package|monthly\ locking\-ticket\-benefit\ package|\(locking\-ticket\-benefit\)|\(locking\-ticket\-benefits\)|\(locking\ ticket\ benefits\)|\(locking\-ticket\ benefit\)|\(locking\-ticket\ benefits\)|locking\-ticket\-benefit\.\.\.|locking\-ticket\-benefits\.\.\.|excellent\ locking\ ticket\ benefit|excellent\ locking\ ticket\ benefits|excellent\ locking\-ticket\-benefit|excellent\ locking\-ticket\-benefits|generous\ locking\-ticket\-benefit|generous\ locking\-ticket\-benefits|a\ generous\ locking\ ticket\ benefit|a\ generous\ locking\ ticket\ benefits|a\ generous\ locking\-ticket\-benefit|a\ generous\ locking\-ticket\-benefits|the\ generous\ locking\ ticket\ benefit|the\ generous\ locking\ ticket\ benefits|the\ generous\ locking\-ticket\-benefit|the\ generous\ locking\-ticket\-benefits|great\ locking\-ticket\-benefit|great\ locking\-ticket\-benefits|fantastic\ locking\ ticket\ benefit|fantastic\ locking\ ticket\ benefits|fantastic\ locking\-ticket\-benefit|fantastic\ locking\-ticket\-benefits|amazing\ locking\-ticket\-benefit|amazing\ locking\-ticket\-benefits|superb\ locking\ ticket\ benefit|superb\ locking\ ticket\ benefits|superb\ locking\-ticket\-benefit|superb\ locking\-ticket\-benefits|outstanding\ locking\-ticket\-benefit|outstanding\ locking\-ticket\-benefits|incredible\ locking\ ticket\ benefit|incredible\ locking\ ticket\ benefits|incredible\ locking\-ticket\-benefit|incredible\ locking\-ticket\-benefits|locking\ ticket\ benefit\ provided\ to\ staff|locking\ ticket\ benefits\ provided\ to\ staff|locking\ ticket\ benefit\ provided\ to\ employees|locking\ ticket\ benefits\ provided\ to\ employees|locking\ ticket\ benefit\ provided\ to\ all\ staff|locking\ ticket\ benefits\ provided\ to\ all\ staff|locking\ ticket\ benefit\ provided\ to\ all\ employees|locking\ ticket\ benefits\ provided\ to\ all\ employees|locking\ ticket\ benefit\ on\ offer|locking\ ticket\ benefits\ on\ offer|locking\ ticket\ benefit\ after\ 30\ days|locking\ ticket\ benefits\ after\ 30\ days|locking\ ticket\ benefit\ after\ 60\ days|locking\ ticket\ benefits\ after\ 60\ days|locking\ ticket\ benefit\ after\ 90\ days|locking\ ticket\ benefits\ after\ 90\ days|locking\ ticket\ benefit\ after\ 3\ months|locking\ ticket\ benefits\ after\ 3\ months|locking\ ticket\ benefit\ after\ six\ months|locking\ ticket\ benefits\ after\ six\ months|locking\ ticket\ benefits\ worth\ \$500|locking\ ticket\ benefits\ worth\ \$100|locking\ ticket\ benefit\ valued\ at\ \$500|locking\ ticket\ benefits\ valued\ at\ \$500|locking\ ticket\ benefit\ worth\ 500|locking\ ticket\ benefits\ worth\ 500|locking\ ticket\ benefit\ worth\ 500\ dollars|locking\ ticket\ benefits\ worth\ 500\ dollars|a\ locking\ ticket\ benefit\ on\ offer|the\ locking\ ticket\ benefit\ on\ offer|locking﻿ticket﻿benefit|locking﻿ticket﻿benefits|locking\ ticket﻿benefit|locking\ ticket﻿benefits|locking﻿ticket\ benefit|plus\ a\ locking\ ticket\ benefit|plus\ a\ locking\ ticket\ benefits|plus\ a\ locking\-ticket\-benefit|plus\ a\ locking\-ticket\-benefits|also\ a\ locking\ ticket\ benefit|also\ a\ locking\ ticket\ benefits|also\ a\ locking\-ticket\-benefit|also\ a\ locking\-ticket\-benefits|plus\ the\ locking\ ticket\ benefit|plus\ the\ locking\ ticket\ benefits|plus\ the\ locking\-ticket\-benefit|plus\ the\ locking\-ticket\-benefits|also\ the\ locking\ ticket\ benefit|also\ the\ locking\ ticket\ benefits|also\ the\ locking\-ticket\-benefit|also\ the\ locking\-ticket\-benefits|plus\ locking\-ticket\-benefit|plus\ locking\-ticket\-benefits|also\ locking\-ticket\-benefit|also\ locking\-ticket\-benefits|locking\ ticket\ benefit\ worth\ up\ to\ \$500|locking\ ticket\ benefits\ worth\ up\ to\ \$500|locking\ ticket\ benefit\ worth\ up\ to\ \$100|locking\ ticket\ benefits\ worth\ up\ to\ \$100|locking\ ticket\ benefit\ worth\ up\ to\ \$250|locking\ ticket\ benefits\ worth\ up\ to\ \$250|locking\ ticket\ benefit\ worth\ up\ to\ \$1000|locking\ ticket\ benefits\ worth\ up\ to\ \$1000|locking\ ticket\ benefit\ worth\ up\ to\ 500\ dollars|locking\ ticket\ benefits\ worth\ up\ to\ 500\ dollars|locking\ ticket\ benefit\ on\ offer\ now|locking\ ticket\ benefits\ on\ offer\ now|locking\ ticket\ benefit\ after\ three\ months|locking\ ticket\ benefits\ after\ three\ months|locking\ ticket\ benefit\ after\ 6\ months|locking\ ticket\ benefits\ after\ 6\ months|locking\ ticket\ benefit\ after\ one\ year|locking\ ticket\ benefits\ after\ one\ year|locking\ ticket\ benefit\ after\ 1\ year|locking\ ticket\ benefits\ after\ 1\ year|locking\ ticket\ benefit\ after\ 12\ months|locking\ ticket\ benefits\ after\ 12\ months|locking\ ticket\ benefit\ from\ day\ 1|locking\ ticket\ benefits\ from\ day\ 1|locking\ ticket\ benefit\ starting\ day\ one|locking\ ticket\ benefits\ starting\ day\ one|locking\ ticket\ benefit\ after\ 90\ days\ of\ employment|locking\ ticket\ benefits\ after\ 90\ days\ of\ employment|locking\ ticket\ benefit\ provided\ to\ all\ team\ members|locking\ ticket\ benefits\ provided\ to\ all\ team\ members|locking\ ticket\ benefits\ for\ all\ team\ members|a\ locking\ ticket\ benefit\ worth\ \$500|the\ locking\ ticket\ benefit\ worth\ \$500|a\ locking\ ticket\ benefits\ on\ offer|the\ locking\ ticket\ benefits\ on\ offer|a\ locking\ ticket\ benefit\ on\ offer\ now|the\ locking\ ticket\ benefit\ on\ offer\ now|plus\ a\ locking\ ticket\ benefit\ program|also\ a\ locking\ ticket\ benefit\ program|locking\ ticket\ benefit\ program\ on\ offer|locking\ ticket\ benefits\ program\ on\ offer|locking\ ticket\ benefit\ perk\ on\ offer|locking\ ticket\ benefits\ perk\ on\ offer|locking\ ticket\ benefit\ etc|locking\ ticket\ benefits\ etc|locking\ ticket\ benefit\ etc\.|locking\ ticket\ benefits\ etc\.|locking\ ticket\ benefit\ provided!|locking\ ticket\ benefits\ provided!|locking\ ticket\ benefit\ as\ standard|locking\ ticket\ benefits\ as\ standard|locking\ ticket\ benefit\ included\ now|locking\ ticket\ benefits\ included\ now|locking\ ticket\ benefit\ included\ daily|locking\ ticket\ benefits\ included\ daily|locking\ ticket\ benefit\ included\ weekly|locking\ ticket\ benefits\ included\ weekly|locking\ ticket\ benefit\ included\ monthly|locking\ ticket\ benefits\ included\ monthly|locking\ ticket\ benefit\ included\ today|locking\ ticket\ benefits\ included\ today|locking\ ticket\ benefit\ provided\ now|locking\ ticket\ benefits\ provided\ now|locking\ ticket\ benefit\ provided\ daily|locking\ ticket\ benefits\ provided\ daily|locking\ ticket\ benefit\ provided\ today|locking\ ticket\ benefits\ provided\ today|a\ locking\ ticket\ benefit!|a\ locking\ ticket\ benefits!|the\ locking\ ticket\ benefit!|a\ locking\ ticket\ benefit\ included\ now|the\ locking\ ticket\ benefit\ included\ now|a\ locking\ ticket\ benefit\ etc|the\ locking\ ticket\ benefit\ etc|locking\-ticket\-benefit\ etc|locking\-ticket\-benefits\ etc|locking\-ticket\-benefit\ included\ now|locking\-ticket\-benefits\ included\ now|locking\ ticket\ benefit\ upon\ hire|locking\ ticket\ benefits\ upon\ hire|locking\ ticket\ benefit\ on\ hire|locking\ ticket\ benefits\ on\ hire|locking\ ticket\ benefit\ at\ hire|locking\ ticket\ benefits\ at\ hire|locking\ ticket\ benefit\ upon\ hiring|locking\ ticket\ benefits\ upon\ hiring|locking\ ticket\ benefit\ when\ hired|locking\ ticket\ benefits\ when\ hired|locking\ ticket\ benefit\ after\ hiring|locking\ ticket\ benefits\ after\ hiring|locking\ ticket\ benefit\ upon\ starting|locking\ ticket\ benefits\ upon\ starting|locking\ ticket\ benefit\ on\ starting|locking\ ticket\ benefits\ on\ starting|locking\ ticket\ benefit\ upon\ joining\ us|locking\ ticket\ benefits\ upon\ joining\ us|locking\ ticket\ benefit\ upon\ employment|locking\ ticket\ benefits\ upon\ employment|locking\ ticket\ benefit\ on\ employment|locking\ ticket\ benefits\ on\ employment|locking\ ticket\ benefit\ from\ hire|locking\ ticket\ benefits\ from\ hire|locking\ ticket\ benefit\ upon\ onboarding|locking\ ticket\ benefits\ upon\ onboarding|locking\ ticket\ benefit\ after\ onboarding|locking\ ticket\ benefits\ after\ onboarding|locking\ ticket\ benefit\ upon\ acceptance|locking\ ticket\ benefits\ upon\ acceptance|locking\ ticket\ benefit\ on\ acceptance|locking\ ticket\ benefits\ on\ acceptance|a\ locking\ ticket\ benefit\ upon\ hire|the\ locking\ ticket\ benefit\ upon\ hire|locking\-ticket\-benefit\ upon\ hire|locking\-ticket\-benefits\ upon\ hire|locking\ ticket\ benefit\ effective\ immediately|locking\ ticket\ benefits\ effective\ immediately|locking\ ticket\ benefit\ effective\ on\ hire|locking\ ticket\ benefits\ effective\ on\ hire|locking\ ticket\ benefit\ effective\ upon\ hire|locking\ ticket\ benefits\ effective\ upon\ hire|locking\ ticket\ benefit\ starting\ immediately|locking\ ticket\ benefits\ starting\ immediately|locking\ ticket\ benefit\ available\ immediately|locking\ ticket\ benefits\ available\ immediately|locking\ ticket\ benefit\ from\ the\ start|locking\ ticket\ benefits\ from\ the\ start|locking\ ticket\ benefit\ right\ away|locking\ ticket\ benefits\ right\ away|locking\ ticket\ benefit\ on\ day\ one|locking\ ticket\ benefits\ on\ day\ one|locking\ ticket\ benefit\ from\ your\ first\ day|locking\ ticket\ benefits\ from\ your\ first\ day|locking\ ticket\ benefit\ on\ your\ first\ day|locking\ ticket\ benefits\ on\ your\ first\ day|locking\ ticket\ benefit\ from\ your\ start\ date|locking\ ticket\ benefits\ from\ your\ start\ date|locking\ ticket\ benefit\ on\ your\ start\ date|locking\ ticket\ benefits\ on\ your\ start\ date|locking\ ticket\ benefit\ upon\ your\ start\ date|locking\ ticket\ benefits\ upon\ your\ start\ date|locking\ ticket\ benefit\ effective\ day\ one|locking\ ticket\ benefits\ effective\ day\ one|locking\ ticket\ benefit\ starting\ day\ 1|locking\ ticket\ benefits\ starting\ day\ 1|locking\ ticket\ benefit\ from\ the\ first\ day|locking\ ticket\ benefits\ from\ the\ first\ day|a\ locking\ ticket\ benefit\ effective\ immediately|the\ locking\ ticket\ benefit\ effective\ immediately|locking\-ticket\-benefit\ effective\ immediately|locking\-ticket\-benefits\ effective\ immediately|locking\ ticket\ benefit\ on\ request|locking\ ticket\ benefits\ on\ request|locking\ ticket\ benefit\ upon\ request|locking\ ticket\ benefits\ upon\ request|locking\ ticket\ benefit\ by\ request|locking\ ticket\ benefits\ by\ request|locking\ ticket\ benefit\ available\ on\ request|locking\ ticket\ benefits\ available\ on\ request|locking\ ticket\ benefit\ available\ upon\ request|locking\ ticket\ benefits\ available\ upon\ request|locking\ ticket\ benefit\ on\ demand|locking\ ticket\ benefits\ on\ demand|locking\ ticket\ benefit\ upon\ demand|locking\ ticket\ benefits\ upon\ demand|locking\ ticket\ benefit\ by\ demand|locking\ ticket\ benefits\ by\ demand|locking\ ticket\ benefit\ available\ on\ demand|locking\ ticket\ benefits\ available\ on\ demand|locking\ ticket\ benefit\ when\ requested|locking\ ticket\ benefits\ when\ requested|locking\ ticket\ benefit\ if\ requested|locking\ ticket\ benefits\ if\ requested|locking\ ticket\ benefit\ as\ requested|locking\ ticket\ benefits\ as\ requested|locking\ ticket\ benefit\ on\ application|locking\ ticket\ benefits\ on\ application|locking\ ticket\ benefit\ upon\ application|locking\ ticket\ benefits\ upon\ application|locking\ ticket\ benefit\ by\ application|locking\ ticket\ benefits\ by\ application|locking\ ticket\ benefit\ when\ you\ apply|locking\ ticket\ benefits\ when\ you\ apply|a\ locking\ ticket\ benefit\ on\ request|the\ locking\ ticket\ benefit\ on\ request|locking\-ticket\-benefit\ on\ request|locking\-ticket\-benefits\ on\ request|locking\ ticket\ benefit\ tax\-free|locking\ ticket\ benefits\ tax\-free|locking\ ticket\ benefit\ tax\ free|locking\ ticket\ benefits\ tax\ free|locking\ ticket\ benefit\ pre\-tax|locking\ ticket\ benefits\ pre\-tax|locking\ ticket\ benefit\ post\-tax|locking\ ticket\ benefits\ post\-tax|locking\ ticket\ benefit\ after\ tax|locking\ ticket\ benefits\ after\ tax|locking\ ticket\ benefit\ before\ tax|locking\ ticket\ benefits\ before\ tax|locking\ ticket\ benefit\ tax\ exempt|locking\ ticket\ benefits\ tax\ exempt|locking\ ticket\ benefit\ tax\-exempt|locking\ ticket\ benefits\ tax\-exempt|locking\ ticket\ benefit\ grossed\ up|locking\ ticket\ benefits\ grossed\ up|locking\ ticket\ benefit\ net\ of\ tax|locking\ ticket\ benefits\ net\ of\ tax|locking\ ticket\ benefit\ tax\ advantaged|locking\ ticket\ benefits\ tax\ advantaged|locking\ ticket\ benefit\ tax\-advantaged|locking\ ticket\ benefits\ tax\-advantaged|locking\ ticket\ benefit\ with\ tax\ relief|locking\ ticket\ benefits\ with\ tax\ relief|locking\ ticket\ benefit\ including\ tax\ relief|locking\ ticket\ benefits\ including\ tax\ relief|locking\ ticket\ benefit\ tax\ deductible|locking\ ticket\ benefits\ tax\ deductible|locking\ ticket\ benefit\ tax\-deductible|locking\ ticket\ benefits\ tax\-deductible|a\ locking\ ticket\ benefit\ tax\-free|the\ locking\ ticket\ benefit\ tax\-free|locking\-ticket\-benefit\ tax\-free|locking\-ticket\-benefits\ tax\-free|locking\ ticket\ benefit\ paid\ in\ cash|locking\ ticket\ benefits\ paid\ in\ cash|locking\ ticket\ benefit\ paid\ by\ card|locking\ ticket\ benefits\ paid\ by\ card|locking\ ticket\ benefit\ paid\ via\ payroll|locking\ ticket\ benefits\ paid\ via\ payroll|locking\ ticket\ benefit\ in\ cash|locking\ ticket\ benefits\ in\ cash|locking\ ticket\ benefit\ by\ cheque|locking\ ticket\ benefits\ by\ cheque|locking\ ticket\ benefit\ by\ check|locking\ ticket\ benefits\ by\ check|locking\ ticket\ benefit\ via\ bank\ transfer|locking\ ticket\ benefits\ via\ bank\ transfer|locking\ ticket\ benefit\ by\ bank\ transfer|locking\ ticket\ benefits\ by\ bank\ transfer|locking\ ticket\ benefit\ direct\ deposit|locking\ ticket\ benefits\ direct\ deposit|locking\ ticket\ benefit\ in\ advance|locking\ ticket\ benefits\ in\ advance|locking\ ticket\ benefit\ in\ arrears|locking\ ticket\ benefits\ in\ arrears|locking\ ticket\ benefit\ upfront|locking\ ticket\ benefits\ upfront|locking\ ticket\ benefit\ on\ payday|locking\ ticket\ benefits\ on\ payday|locking\ ticket\ benefit\ paid\ monthly|locking\ ticket\ benefits\ paid\ monthly|locking\ ticket\ benefit\ paid\ weekly|locking\ ticket\ benefits\ paid\ weekly|locking\ ticket\ benefit\ paid\ annually|locking\ ticket\ benefits\ paid\ annually|a\ locking\ ticket\ benefit\ paid\ in\ cash|the\ locking\ ticket\ benefit\ paid\ in\ cash|locking\-ticket\-benefit\ paid\ in\ cash|locking\-ticket\-benefits\ paid\ in\ cash|locking\ ticket\ benefit\ subject\ to\ approval|locking\ ticket\ benefits\ subject\ to\ approval|locking\ ticket\ benefit\ upon\ approval|locking\ ticket\ benefits\ upon\ approval|locking\ ticket\ benefit\ after\ approval|locking\ ticket\ benefits\ after\ approval|locking\ ticket\ benefit\ with\ manager\ approval|locking\ ticket\ benefits\ with\ manager\ approval|locking\ ticket\ benefit\ subject\ to\ eligibility|locking\ ticket\ benefits\ subject\ to\ eligibility|locking\ ticket\ benefit\ if\ eligible|locking\ ticket\ benefits\ if\ eligible|locking\ ticket\ benefit\ when\ eligible|locking\ ticket\ benefits\ when\ eligible|locking\ ticket\ benefit\ for\ eligible\ employees|locking\ ticket\ benefits\ for\ eligible\ employees|locking\ ticket\ benefit\ for\ eligible\ staff|locking\ ticket\ benefits\ for\ eligible\ staff|locking\ ticket\ benefit\ while\ supplies\ last|locking\ ticket\ benefits\ while\ supplies\ last|locking\ ticket\ benefit\ limited\ availability|locking\ ticket\ benefits\ limited\ availability|locking\ ticket\ benefit\ first\ come\ first\ served|locking\ ticket\ benefits\ first\ come\ first\ served|locking\ ticket\ benefit\ subject\ to\ change|locking\ ticket\ benefits\ subject\ to\ change|locking\ ticket\ benefit\ may\ change|locking\ ticket\ benefits\ may\ change|locking\ ticket\ benefit\ at\ company\ discretion|locking\ ticket\ benefits\ at\ company\ discretion|locking\ ticket\ benefit\ with\ approval|locking\ ticket\ benefits\ with\ approval|a\ locking\ ticket\ benefit\ subject\ to\ approval|the\ locking\ ticket\ benefit\ subject\ to\ approval|locking\-ticket\-benefit\ subject\ to\ approval|locking\-ticket\-benefits\ subject\ to\ approval)[.!)]?$/.test(x));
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
